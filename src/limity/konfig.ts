/**
 * Ustawienia źródła `limity` z `[czujka.zrodlo]`. Wszystko, co dotyczy
 * konkretnego użytkownika (kolektory, adresy, pule, hosty, dozwolone typy pracy),
 * żyje w prywatnym `czujki.toml`; kod zna tylko mechanizm.
 */
import type { PauseWindow } from "../okna_ciszy.ts";
import { createHash } from "node:crypto";
import { ConfigError } from "../types.ts";
import { onlyKeys } from "../validate.ts";

export interface CacheCollector {
  name: string;
  type: "cache";
  /** Katalog z plikami `<dostawca>.json` (pole `usageLimits`). */
  dir: string;
}

export interface UsageCollector {
  name: string;
  type: "usage";
  /** Pełny adres migawki `GET …/v1/usage`. */
  url: string;
  /**
   * Skąd login i hasło HTTP Basic: klucze config.toml Floty albo plik JSON z
   * polami `username` i `password`, który już leży na maszynie (czytany w
   * miejscu, nigdzie nie kopiowany).
   */
  auth:
    | { type: "flota"; loginKey: string; passwordKey: string }
    | { type: "plik"; path: string };
}

export type Collector = CacheCollector | UsageCollector;

/** Odniesienie do pomiaru: `<kolektor>:<dostawca albo licznik>/<okno>`. */
export interface MeasureRef {
  collector: string;
  /** `<dostawca>/<okno>` po stronie kolektora. */
  key: string;
}

export type WindowRole = "budzet" | "ograniczenie";

/**
 * Jedno fizyczne okno limitu (np. tygodniowe okno konta). Każde okno jest
 * opisane raz; zakresy modeli (pule) tylko się do niego odwołują, więc jego
 * budżet nigdy nie jest liczony dwa razy.
 */
export interface WindowConfig {
  name: string;
  /**
   * `budzet`: okno, dla którego liczy się tempo i rezerwę przed resetem.
   * `ograniczenie`: okno, które tylko musi mieć zapas (np. krótkie okno albo
   * dodatkowe okno jednego modelu). Wynika z odwołań pul.
   */
  role: WindowRole;
  measures: MeasureRef[];
  /** Etykieta konta (jawne potwierdzenie, że to inne konto niż w innym oknie). */
  account?: string;
  /**
   * Tożsamość okna: konto, pomiary i źródła kolektorów. Historia i deduplikacja
   * są z nią związane; zmiana źródła = zimny start. Tylko skrót (bez adresu
   * usługi i ścieżki katalogu).
   */
  identity: string;
}

export type PoolKind = "subskrypcja" | "przedplata" | "api";

/** Zakres modeli korzystający z fizycznych okien. */
export interface PoolConfig {
  name: string;
  kind: PoolKind;
  /** Opis zakresu modeli, np. „model A (wszystkie warianty)”. */
  models: string;
  /** Gdzie pula jest używalna (etykiety maszyn). */
  hosts: string[];
  /** Dozwolone typy pracy (etykiety); pusta lista = bez sugestii i bez sygnału. */
  work: string[];
  /** Okno budżetu (tylko subskrypcja). */
  budget?: string;
  /** Okna, które dodatkowo muszą mieć zapas. */
  constraints: string[];
}

export interface Params {
  /** Najstarszy pomiar uznawany za świeży. */
  freshMs: number;
  /** Najkrótsza historia bieżącego odcinka okna przed pierwszym sygnałem. */
  historyMs: number;
  /** Najmniej próbek w bieżącym odcinku. */
  minSamples: number;
  /** Najmniejsze pokrycie odcinka próbkami (0–1). */
  coverage: number;
  /** Przerwa między próbkami, powyżej której czas nie liczy się do pokrycia. */
  gapMs: number;
  /** Punkty procentowe zostawiane zawsze nietknięte. */
  buffer: number;
  /** Najmniejsza rezerwa (pp), która daje sygnał. */
  threshold: number;
  /** Sygnał tylko, gdy reset jest bliżej niż tyle. */
  horizonMs: number;
  /** Ten sam odcinek puli/okna najwyżej raz na tyle. */
  spacingMs: number;
  /** Ważność sygnału. */
  validityMs: number;
  /** Największa dopuszczalna różnica (pp) między kolektorami. */
  tolerance: number;
  /** Mnożnik tempa zużycia (ostrożność prognozy, ≥ 1). */
  margin: number;
  /**
   * Najkrótszy ciągły (bez przerw ponad `gapMs`) końcowy odcinek historii okna
   * budżetu: po dłuższej przerwie w danych sygnał wraca dopiero po tylu
   * godzinach ciągłych próbek.
   */
  continuityMs: number;
  /** Najmniej kolejnych próbek z tym samym resetem w oknie-ograniczeniu. */
  limitSamples: number;
  /** Najmniejszy wzrost budżetu (pp), po którym ta sama okazja jest zgłaszana ponownie. */
  change: number;
  /**
   * Najkrótszy czas poza ciszą do resetu, przy którym sygnał ma sens
   * (sprawdzany tylko przy oknach ciszy).
   */
  minUsefulMs: number;
  /** Okna ciszy czujki: tempo i prognoza liczone tylko za czas poza nimi. */
  pauses?: PauseWindow[];
}

export interface LimitsConfig {
  collectors: Collector[];
  windows: WindowConfig[];
  pools: PoolConfig[];
  params: Params;
}

/** Najdłuższy horyzont prognozy (rok przestępny). */
export const MAX_HORIZON_MS = 366 * 86_400_000;

export const DEFAULTS: Params = {
  freshMs: 20 * 60_000,
  historyMs: 24 * 3_600_000,
  minSamples: 12,
  coverage: 0.5,
  gapMs: 30 * 60_000,
  buffer: 10,
  threshold: 15,
  horizonMs: 48 * 3_600_000,
  spacingMs: 6 * 3_600_000,
  validityMs: 2 * 3_600_000,
  tolerance: 3,
  margin: 1.25,
  continuityMs: 2 * 3_600_000,
  limitSamples: 3,
  change: 5,
  minUsefulMs: 2 * 3_600_000,
};

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const KEY = /^[A-Za-z0-9_.-]{1,100}$/;
const PART = /^[A-Za-z0-9_.@-]{1,80}$/;
const LABEL_LIMIT = 120;

export function parseDuration(value: unknown, where: string): number {
  const match = typeof value === "string"
    ? /^([0-9]{1,6})(m|h|d)$/.exec(value)
    : null;
  if (!match) {
    throw new ConfigError(`${where}: oczekiwano np. "20m", "6h", "2d"`);
  }
  const ms = Number(match[1]) *
    { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m"];
  if (ms <= 0) throw new ConfigError(`${where}: musi być dodatnie`);
  return ms;
}

function number(
  value: unknown,
  where: string,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigError(`${where}: oczekiwano liczby`);
  }
  if (value < min || value > max) {
    throw new ConfigError(`${where}: od ${min} do ${max}`);
  }
  return value;
}

function label(value: unknown, where: string): string {
  if (
    typeof value !== "string" || !value.trim() ||
    value.length > LABEL_LIMIT || /\p{Cc}/u.test(value)
  ) {
    throw new ConfigError(
      `${where}: niepusty napis do ${LABEL_LIMIT} znaków, bez znaków sterujących`,
    );
  }
  return value.trim();
}

function name(value: unknown, where: string): string {
  if (typeof value !== "string" || !NAME.test(value)) {
    throw new ConfigError(`${where}: małe litery, cyfry, - i _ (do 40 znaków)`);
  }
  return value;
}

function table(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`${where}: oczekiwano tabeli`);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, where: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ConfigError(`${where}: oczekiwano listy`);
  }
  return value;
}

function absolutePath(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) {
    throw new ConfigError(`${where}: ścieżka bezwzględna`);
  }
  if (/\p{Cc}|,/u.test(value) || value.split("/").includes("..")) {
    throw new ConfigError(`${where}: niedozwolone znaki`);
  }
  return value.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

function parseCollector(raw: unknown, index: number): Collector {
  const where = `zrodlo.kolektor #${index + 1}`;
  const r = table(raw, where);
  const collectorName = name(r.nazwa, `${where}: nazwa`);
  if (r.typ === "cache") {
    onlyKeys(r, ["nazwa", "katalog"], where);
    return {
      name: collectorName,
      type: "cache",
      dir: absolutePath(r.katalog, `${where}: katalog`),
    };
  }
  if (r.typ === "usage") {
    onlyKeys(r, ["nazwa", "adres", "login", "haslo", "plik_logowania"], where);
    let url: URL;
    try {
      url = new URL(String(r.adres));
    } catch {
      throw new ConfigError(`${where}: adres: pełny adres https://…`);
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new ConfigError(
        `${where}: adres: tylko https://, bez danych logowania w adresie`,
      );
    }
    if (r.plik_logowania !== undefined) {
      if (r.login !== undefined || r.haslo !== undefined) {
        throw new ConfigError(
          `${where}: plik_logowania albo login i haslo, nie oba`,
        );
      }
      return {
        name: collectorName,
        type: "usage",
        url: url.href,
        auth: {
          type: "plik",
          path: absolutePath(r.plik_logowania, `${where}: plik_logowania`),
        },
      };
    }
    for (const field of ["login", "haslo"] as const) {
      if (typeof r[field] !== "string" || !KEY.test(r[field] as string)) {
        throw new ConfigError(
          `${where}: ${field}: klucz config.toml Floty (albo plik_logowania)`,
        );
      }
    }
    return {
      name: collectorName,
      type: "usage",
      url: url.href,
      auth: {
        type: "flota",
        loginKey: r.login as string,
        passwordKey: r.haslo as string,
      },
    };
  }
  throw new ConfigError(`${where}: typ: "cache" albo "usage"`);
}

function parseMeasure(
  value: unknown,
  where: string,
  collectors: Set<string>,
): MeasureRef {
  const match = typeof value === "string"
    ? /^([^:]+):([^/]+)\/(.+)$/.exec(value)
    : null;
  if (!match || !PART.test(match[2]) || !PART.test(match[3])) {
    throw new ConfigError(
      `${where}: pomiar w postaci "<kolektor>:<dostawca>/<okno>"`,
    );
  }
  if (!collectors.has(match[1])) {
    throw new ConfigError(`${where}: nieznany kolektor ${match[1]}`);
  }
  return { collector: match[1], key: `${match[2]}/${match[3]}` };
}

/**
 * Adres usługi jako klucz źródła: bez fragmentu (`#…` nie trafia do serwera) i
 * bez końcowych ukośników ścieżki; wielkość liter hosta i domyślny port
 * normalizuje już `URL`. Zapytanie zostaje (to może być inne źródło).
 */
export function requestKey(href: string): string {
  const url = new URL(href);
  url.hash = "";
  if (url.pathname !== "/") {
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  }
  return url.href;
}

/** Źródło kolektora w tożsamości okna (katalog albo znormalizowany adres). */
function collectorSource(c: Collector): string {
  return c.type === "cache" ? `cache:${c.dir}` : `usage:${requestKey(c.url)}`;
}

function parseWindow(
  raw: unknown,
  index: number,
  collectors: Map<string, Collector>,
): Omit<WindowConfig, "role"> {
  const where = `zrodlo.okno #${index + 1}`;
  const r = table(raw, where);
  onlyKeys(r, ["nazwa", "pomiary", "konto"], where);
  const windowName = name(r.nazwa, `${where}: nazwa`);
  const measures = list(r.pomiary, `${where}: pomiary`).map((m) =>
    parseMeasure(m, `${where}: pomiary`, new Set(collectors.keys()))
  );
  if (!measures.length) {
    throw new ConfigError(`${where}: pomiary: co najmniej jeden pomiar`);
  }
  const keys = measures.map((m) => `${m.collector}:${m.key}`);
  if (new Set(keys).size !== keys.length) {
    throw new ConfigError(`${where}: pomiary: powtórzony pomiar`);
  }
  const account = r.konto === undefined
    ? undefined
    : label(r.konto, `${where}: konto`);
  // Do stanu, kolejki i kursora trafia tylko skrót: adres usługi (z
  // zapytaniem) ani ścieżka katalogu nie są nigdzie zapisywane.
  const identity = createHash("sha256").update(
    `czujka-botow/okno/v1\n${
      JSON.stringify([
        account ?? null,
        measures.map((m) =>
          `${collectorSource(collectors.get(m.collector)!)}|${m.key}`
        ).sort(),
      ])
    }`,
  ).digest("hex").slice(0, 32);
  return {
    name: windowName,
    measures,
    ...(account ? { account } : {}),
    identity,
  };
}

function parsePool(
  raw: unknown,
  index: number,
  windows: Set<string>,
): PoolConfig {
  const where = `zrodlo.pula #${index + 1}`;
  const r = table(raw, where);
  if (r.okno !== undefined) {
    throw new ConfigError(
      `${where}: okna opisuje się raz w [[czujka.zrodlo.okno]], a pula wskazuje je przez budzet i ograniczenia`,
    );
  }
  onlyKeys(
    r,
    ["nazwa", "rodzaj", "modele", "hosty", "prace", "budzet", "ograniczenia"],
    where,
  );
  const kind = r.rodzaj ?? "subskrypcja";
  if (kind !== "subskrypcja" && kind !== "przedplata" && kind !== "api") {
    throw new ConfigError(
      `${where}: rodzaj: "subskrypcja", "przedplata" albo "api"`,
    );
  }
  const hosts = list(r.hosty, `${where}: hosty`).map((h) =>
    label(h, `${where}: hosty`)
  );
  if (!hosts.length) {
    throw new ConfigError(`${where}: hosty: co najmniej jeden`);
  }
  const work = list(r.prace, `${where}: prace`).map((p) =>
    label(p, `${where}: prace`)
  );
  if (new Set(work).size !== work.length) {
    throw new ConfigError(`${where}: prace: powtórzony typ pracy`);
  }
  const ref = (value: unknown, field: string) => {
    if (typeof value !== "string" || !windows.has(value)) {
      throw new ConfigError(`${where}: ${field}: nazwa okna z zrodlo.okno`);
    }
    return value;
  };
  const constraints = list(r.ograniczenia, `${where}: ograniczenia`).map((w) =>
    ref(w, "ograniczenia")
  );
  if (new Set(constraints).size !== constraints.length) {
    throw new ConfigError(`${where}: ograniczenia: powtórzone okno`);
  }
  let budget: string | undefined;
  if (kind === "subskrypcja") {
    budget = ref(r.budzet, "budzet");
    if (constraints.includes(budget)) {
      throw new ConfigError(
        `${where}: okno ${budget} nie może być budżetem i ograniczeniem naraz`,
      );
    }
  } else if (r.budzet !== undefined || constraints.length || work.length) {
    throw new ConfigError(
      `${where}: ${kind}: bez budżetu, ograniczeń i prac (takie pule tylko się wyświetla)`,
    );
  }
  return {
    name: name(r.nazwa, `${where}: nazwa`),
    kind,
    models: label(r.modele, `${where}: modele`),
    hosts,
    work,
    ...(budget ? { budget } : {}),
    constraints,
  };
}

/**
 * Ten sam katalog albo ten sam adres w dwóch kolektorach to jedno źródło
 * policzone dwa razy (jeden plik dałby dwa budżety).
 */
function checkCollectorSources(collectors: Collector[]): void {
  const seen = new Map<string, string>();
  for (const c of collectors) {
    const key = collectorSource(c);
    const other = seen.get(key);
    if (other) {
      throw new ConfigError(
        `zrodlo.kolektor ${c.name}: to samo źródło co ${other} (jedno źródło czytamy raz)`,
      );
    }
    seen.set(key, c.name);
  }
}

/**
 * Jeden pomiar należy do jednego okna, a ten sam `<dostawca>/<okno>` z dwóch
 * kolektorów w dwóch różnych oknach to prawie zawsze to samo konto policzone
 * dwa razy: dozwolone tylko przy jawnie różnych etykietach `konto`.
 */
function checkWindowSources(windows: Omit<WindowConfig, "role">[]): void {
  const owners = new Map<string, string>();
  const byKey = new Map<string, Omit<WindowConfig, "role">[]>();
  for (const w of windows) {
    for (const m of w.measures) {
      const full = `${m.collector}:${m.key}`;
      const owner = owners.get(full);
      if (owner) {
        throw new ConfigError(
          `zrodlo.okno ${w.name}: pomiar ${full} jest już w oknie ${owner} (jedno okno liczone raz)`,
        );
      }
      owners.set(full, w.name);
      const others = byKey.get(m.key) ?? [];
      for (const other of others) {
        if (other.name === w.name) continue;
        if (!w.account || !other.account || w.account === other.account) {
          throw new ConfigError(
            `zrodlo.okno ${w.name}: ${m.key} jest też w oknie ${other.name}; to samo konto opisz jednym oknem z kilkoma pomiarami, a różne konta potwierdź różnymi etykietami konto`,
          );
        }
      }
      byKey.set(m.key, [...others, w]);
    }
  }
}

const PARAM_KEYS = [
  "swiezosc",
  "historia",
  "min_probek",
  "pokrycie",
  "luka",
  "bufor",
  "prog",
  "horyzont",
  "odstep",
  "waznosc",
  "rozbieznosc",
  "margines",
  "ciaglosc",
  "min_probek_ograniczenia",
  "zmiana",
  "min_czas_uzyteczny",
];

function integer(value: unknown, where: string, min: number, max: number) {
  const n = number(value, where, min, max);
  if (!Number.isInteger(n)) throw new ConfigError(`${where}: liczba całkowita`);
  return n;
}

export function parseLimitsConfig(raw: Record<string, unknown>): LimitsConfig {
  onlyKeys(raw, ["kolektor", "okno", "pula", ...PARAM_KEYS], "zrodlo limity");
  const collectors = list(raw.kolektor, "zrodlo.kolektor").map(parseCollector);
  if (!collectors.length) {
    throw new ConfigError(
      "zrodlo limity: co najmniej jeden [[czujka.zrodlo.kolektor]]",
    );
  }
  const byName = new Map(collectors.map((c) => [c.name, c]));
  if (byName.size !== collectors.length) {
    throw new ConfigError("zrodlo.kolektor: powtórzona nazwa");
  }
  checkCollectorSources(collectors);
  const parsedWindows = list(raw.okno, "zrodlo.okno").map((w, i) =>
    parseWindow(w, i, byName)
  );
  const windowNames = new Set(parsedWindows.map((w) => w.name));
  if (windowNames.size !== parsedWindows.length) {
    throw new ConfigError("zrodlo.okno: powtórzona nazwa");
  }
  checkWindowSources(parsedWindows);
  const pools = list(raw.pula, "zrodlo.pula").map((p, i) =>
    parsePool(p, i, windowNames)
  );
  if (!pools.length) {
    throw new ConfigError(
      "zrodlo limity: co najmniej jedna [[czujka.zrodlo.pula]]",
    );
  }
  if (new Set(pools.map((p) => p.name)).size !== pools.length) {
    throw new ConfigError("zrodlo.pula: powtórzona nazwa");
  }
  const roles = new Map<string, WindowRole>();
  for (const pool of pools) {
    const uses: [string, WindowRole][] = [
      ...(pool.budget ? [[pool.budget, "budzet"] as [string, WindowRole]] : []),
      ...pool.constraints.map((c) =>
        [c, "ograniczenie"] as [string, WindowRole]
      ),
    ];
    for (const [w, role] of uses) {
      const prev = roles.get(w);
      if (prev && prev !== role) {
        throw new ConfigError(
          `zrodlo.okno ${w}: jedno okno jest albo budżetem, albo ograniczeniem (inaczej jego zapas liczyłby się dwa razy)`,
        );
      }
      roles.set(w, role);
    }
  }
  const windows: WindowConfig[] = parsedWindows.map((w) => {
    const role = roles.get(w.name);
    if (!role) {
      throw new ConfigError(`zrodlo.okno ${w.name}: żadna pula go nie używa`);
    }
    return { ...w, role };
  });
  const p = { ...DEFAULTS };
  if (raw.swiezosc !== undefined) {
    p.freshMs = parseDuration(raw.swiezosc, "swiezosc");
  }
  if (raw.historia !== undefined) {
    p.historyMs = parseDuration(raw.historia, "historia");
  }
  if (raw.min_probek !== undefined) {
    p.minSamples = integer(raw.min_probek, "min_probek", 2, 10_000);
  }
  if (raw.pokrycie !== undefined) {
    p.coverage = number(raw.pokrycie, "pokrycie", 0, 1);
  }
  if (raw.luka !== undefined) p.gapMs = parseDuration(raw.luka, "luka");
  if (raw.bufor !== undefined) p.buffer = number(raw.bufor, "bufor", 0, 90);
  if (raw.prog !== undefined) p.threshold = number(raw.prog, "prog", 1, 100);
  if (raw.horyzont !== undefined) {
    p.horizonMs = parseDuration(raw.horyzont, "horyzont");
    // Do resetu w horyzoncie liczy się granice okien ciszy: dłuższy horyzont
    // to długie obliczenia blokujące demona.
    if (p.horizonMs > MAX_HORIZON_MS) {
      throw new ConfigError(`horyzont: najwyżej "366d"`);
    }
  }
  if (raw.odstep !== undefined) {
    p.spacingMs = parseDuration(raw.odstep, "odstep");
  }
  if (raw.waznosc !== undefined) {
    p.validityMs = parseDuration(raw.waznosc, "waznosc");
  }
  if (raw.rozbieznosc !== undefined) {
    p.tolerance = number(raw.rozbieznosc, "rozbieznosc", 0, 50);
  }
  if (raw.margines !== undefined) {
    p.margin = number(raw.margines, "margines", 1, 10);
  }
  if (raw.ciaglosc !== undefined) {
    p.continuityMs = parseDuration(raw.ciaglosc, "ciaglosc");
  }
  if (raw.min_probek_ograniczenia !== undefined) {
    p.limitSamples = integer(
      raw.min_probek_ograniczenia,
      "min_probek_ograniczenia",
      2,
      1_000,
    );
  }
  if (raw.zmiana !== undefined) p.change = number(raw.zmiana, "zmiana", 1, 100);
  if (raw.min_czas_uzyteczny !== undefined) {
    p.minUsefulMs = parseDuration(
      raw.min_czas_uzyteczny,
      "min_czas_uzyteczny",
    );
  }
  if (p.buffer + p.threshold > 100) {
    throw new ConfigError("bufor + prog: najwyżej 100");
  }
  return { collectors, windows, pools, params: p };
}
