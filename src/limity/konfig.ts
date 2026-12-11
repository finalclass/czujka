/**
 * Ustawienia źródła `limity` z `[czujka.zrodlo]`. Wszystko, co dotyczy
 * konkretnego użytkownika (kolektory, adresy, pule, hosty, dozwolone typy pracy),
 * żyje w prywatnym `czujki.toml`; kod zna tylko mechanizm.
 */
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
  /** Klucze config.toml Floty z loginem i hasłem HTTP Basic. */
  loginKey: string;
  passwordKey: string;
}

export type Collector = CacheCollector | UsageCollector;

/** Odniesienie do pomiaru: `<kolektor>:<dostawca albo licznik>/<okno>`. */
export interface MeasureRef {
  collector: string;
  /** `<dostawca>/<okno>` po stronie kolektora. */
  key: string;
}

export interface WindowConfig {
  name: string;
  /**
   * `prognoza`: okno, dla którego liczy się tempo i rezerwę przed resetem.
   * `ograniczenie`: krótkie okno, które tylko nie może być wyczerpane.
   */
  role: "prognoza" | "ograniczenie";
  measures: MeasureRef[];
}

export type PoolKind = "subskrypcja" | "przedplata" | "api";

export interface PoolConfig {
  name: string;
  kind: PoolKind;
  /** Opis zakresu modeli, np. „model A (wszystkie warianty)”. */
  models: string;
  /** Gdzie pula jest używalna (etykiety maszyn). */
  hosts: string[];
  /** Dozwolone typy pracy (etykiety); pusta lista = bez sugestii i bez sygnału. */
  work: string[];
  windows: WindowConfig[];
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
}

export interface LimitsConfig {
  collectors: Collector[];
  pools: PoolConfig[];
  params: Params;
}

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

function parseCollector(raw: unknown, index: number): Collector {
  const where = `zrodlo.kolektor #${index + 1}`;
  const r = table(raw, where);
  const collectorName = name(r.nazwa, `${where}: nazwa`);
  if (r.typ === "cache") {
    onlyKeys(r, ["nazwa", "katalog"], where);
    if (typeof r.katalog !== "string" || !r.katalog.startsWith("/")) {
      throw new ConfigError(`${where}: katalog: ścieżka bezwzględna`);
    }
    if (/\p{Cc}|,/u.test(r.katalog) || r.katalog.split("/").includes("..")) {
      throw new ConfigError(`${where}: katalog: niedozwolone znaki`);
    }
    return {
      name: collectorName,
      type: "cache",
      dir: r.katalog.replace(/\/+$/, "") || "/",
    };
  }
  if (r.typ === "usage") {
    onlyKeys(r, ["nazwa", "adres", "login", "haslo"], where);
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
    for (const field of ["login", "haslo"] as const) {
      if (typeof r[field] !== "string" || !KEY.test(r[field] as string)) {
        throw new ConfigError(`${where}: ${field}: klucz config.toml Floty`);
      }
    }
    return {
      name: collectorName,
      type: "usage",
      url: url.href,
      loginKey: r.login as string,
      passwordKey: r.haslo as string,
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

function parseWindow(
  raw: unknown,
  where: string,
  collectors: Set<string>,
): WindowConfig {
  const r = table(raw, where);
  onlyKeys(r, ["nazwa", "rola", "pomiary"], where);
  const role = r.rola ?? "prognoza";
  if (role !== "prognoza" && role !== "ograniczenie") {
    throw new ConfigError(`${where}: rola: "prognoza" albo "ograniczenie"`);
  }
  const measures = list(r.pomiary, `${where}: pomiary`).map((m) =>
    parseMeasure(m, `${where}: pomiary`, collectors)
  );
  if (!measures.length) {
    throw new ConfigError(`${where}: pomiary: co najmniej jeden pomiar`);
  }
  const keys = measures.map((m) => `${m.collector}:${m.key}`);
  if (new Set(keys).size !== keys.length) {
    throw new ConfigError(`${where}: pomiary: powtórzony pomiar`);
  }
  return { name: name(r.nazwa, `${where}: nazwa`), role, measures };
}

function parsePool(
  raw: unknown,
  index: number,
  collectors: Set<string>,
): PoolConfig {
  const where = `zrodlo.pula #${index + 1}`;
  const r = table(raw, where);
  onlyKeys(r, ["nazwa", "rodzaj", "modele", "hosty", "prace", "okno"], where);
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
  const windows = list(r.okno, `${where}: okno`).map((w, i) =>
    parseWindow(w, `${where} okno #${i + 1}`, collectors)
  );
  if (kind === "subskrypcja") {
    if (!windows.some((w) => w.role === "prognoza")) {
      throw new ConfigError(
        `${where}: subskrypcja wymaga co najmniej jednego okna z rolą "prognoza"`,
      );
    }
  } else if (windows.length || work.length) {
    throw new ConfigError(
      `${where}: ${kind}: bez okien i prac (takie pule tylko się wyświetla)`,
    );
  }
  const names = windows.map((w) => w.name);
  if (new Set(names).size !== names.length) {
    throw new ConfigError(`${where}: powtórzona nazwa okna`);
  }
  return {
    name: name(r.nazwa, `${where}: nazwa`),
    kind,
    models: label(r.modele, `${where}: modele`),
    hosts,
    work,
    windows,
  };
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
];

export function parseLimitsConfig(raw: Record<string, unknown>): LimitsConfig {
  onlyKeys(raw, ["kolektor", "pula", ...PARAM_KEYS], "zrodlo limity");
  const collectors = list(raw.kolektor, "zrodlo.kolektor").map(parseCollector);
  if (!collectors.length) {
    throw new ConfigError(
      "zrodlo limity: co najmniej jeden [[czujka.zrodlo.kolektor]]",
    );
  }
  const collectorNames = new Set(collectors.map((c) => c.name));
  if (collectorNames.size !== collectors.length) {
    throw new ConfigError("zrodlo.kolektor: powtórzona nazwa");
  }
  const pools = list(raw.pula, "zrodlo.pula").map((p, i) =>
    parsePool(p, i, collectorNames)
  );
  if (!pools.length) {
    throw new ConfigError(
      "zrodlo limity: co najmniej jedna [[czujka.zrodlo.pula]]",
    );
  }
  if (new Set(pools.map((p) => p.name)).size !== pools.length) {
    throw new ConfigError("zrodlo.pula: powtórzona nazwa");
  }
  // Jeden pomiar należy do jednego okna jednej puli: ta sama pula nie może być
  // policzona dwa razy pod różnymi nazwami.
  const owners = new Map<string, string>();
  for (const pool of pools) {
    for (const window of pool.windows) {
      for (const m of window.measures) {
        const key = `${m.collector}:${m.key}`;
        const owner = owners.get(key);
        if (owner) {
          throw new ConfigError(
            `zrodlo.pula ${pool.name}: pomiar ${key} jest już w ${owner} (jedna pula liczona raz)`,
          );
        }
        owners.set(key, `${pool.name}/${window.name}`);
      }
    }
  }
  const p = { ...DEFAULTS };
  if (raw.swiezosc !== undefined) {
    p.freshMs = parseDuration(raw.swiezosc, "swiezosc");
  }
  if (raw.historia !== undefined) {
    p.historyMs = parseDuration(raw.historia, "historia");
  }
  if (raw.min_probek !== undefined) {
    p.minSamples = number(raw.min_probek, "min_probek", 2, 10_000);
    if (!Number.isInteger(p.minSamples)) {
      throw new ConfigError("min_probek: liczba całkowita");
    }
  }
  if (raw.pokrycie !== undefined) {
    p.coverage = number(raw.pokrycie, "pokrycie", 0, 1);
  }
  if (raw.luka !== undefined) p.gapMs = parseDuration(raw.luka, "luka");
  if (raw.bufor !== undefined) p.buffer = number(raw.bufor, "bufor", 0, 90);
  if (raw.prog !== undefined) p.threshold = number(raw.prog, "prog", 1, 100);
  if (raw.horyzont !== undefined) {
    p.horizonMs = parseDuration(raw.horyzont, "horyzont");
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
  if (p.buffer + p.threshold > 100) {
    throw new ConfigError("bufor + prog: najwyżej 100");
  }
  return { collectors, pools, params: p };
}
