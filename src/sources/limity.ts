/**
 * Źródło `limity`: co przebieg zbiera bieżące limity subskrypcji z kolektorów,
 * dopisuje próbki do trwałej historii (próbki nie budzą bota) i budzi wątek
 * tylko wtedy, gdy ostrożna prognoza pokazuje realną nadwyżkę przed resetem w
 * fizycznym oknie budżetu, z którego korzysta co najmniej jeden zakres modeli
 * z dozwolonymi typami pracy. To wyłącznie rekomendacja: czujka niczego nie
 * uruchamia.
 *
 * Fizyczne okno jest opisane raz; zakresy (pule) tylko się do niego odwołują.
 * Jeden sygnał = jedno okno budżetu, budżet podany raz, lista zakresów, które
 * mogą z niego korzystać (zakres z wyczerpanym własnym ograniczeniem odpada).
 */
import { digest } from "../hash.ts";
import {
  type Collector,
  type LimitsConfig,
  parseLimitsConfig,
  type PoolConfig,
  type WindowConfig,
} from "../limity/konfig.ts";
import {
  type CacheDeps,
  collectCache,
  type CollectorResult,
  collectUsage,
  type Reading,
  safeDiscovered,
  usageEndpoint,
} from "../limity/kolektory.ts";
import {
  addSample,
  emptyHistory,
  type History,
  HistoryFile,
  RESET_TOLERANCE_MS,
  type SeenReading,
  type WindowHistory,
} from "../limity/historia.ts";
import {
  type Forecast,
  forecast,
  limit,
  measureWindow,
  percent,
  trusted,
  type WindowState,
} from "../limity/prognoza.ts";
import type { Params } from "../limity/konfig.ts";
import { formatLocal } from "../czas.ts";
import { pausedAt } from "../okna_ciszy.ts";
import type { Item, PollResult, SecretReader, Source } from "../types.ts";

export interface LimitsDeps {
  secret: SecretReader;
  fetch?: typeof fetch;
  now?: () => number;
  /** Katalog danych demona; bez niego historia żyje tylko w pamięci. */
  dataDir?: string;
  /** Identyfikator czujki (nazwa pliku historii). */
  watchId?: string;
  cache?: CacheDeps;
  /** Odczyt pliku logowania kolektora usage (w testach atrapa). */
  readLoginFile?: (path: string) => Promise<string>;
  /** Rozwiązanie dowiązań katalogu cache (wykrywanie tego samego źródła). */
  realPath?: (path: string) => Promise<string>;
}

/** Ostatnia zgłoszona okazja w oknie budżetu. */
interface Signal {
  /** Tożsamość okna, dla której zgłoszono. */
  identity: string;
  at: number;
  reset: number;
  /** Zgłoszony budżet (pp, zaokrąglony w dół jak w treści). */
  budget: number;
  /** Budżet bez zaokrąglenia (porównania z `zmiana`); brak – stan sprzed zmiany. */
  raw?: number;
  /** Zgłoszone zakresy. */
  scopes: string[];
  /** Licznik zmian konta okna w chwili zgłoszenia (brak – stan sprzed zmiany). */
  epoch?: number;
  /** Zakresy z modelami, hostami i pracami (brak – stan sprzed zmiany). */
  detail?: string;
  /**
   * Dostawa tego zgłoszenia została wycofana albo porzucona bez doręczenia:
   * po upływie odstępu okno może zostać zgłoszone ponownie.
   */
  withdrawn?: true;
  /**
   * Wersja zgłoszenia (rośnie w obrębie okna; zwykle chwila zgłoszenia):
   * trafia do wpisu kolejki, a wycofanie dotyczy tylko tej wersji. Brak –
   * zgłoszenie sprzed wersjonowania.
   */
  version?: number;
}

interface Cursor {
  /** Klucz: nazwa okna budżetu. */
  signals: Record<string, Signal>;
}

const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

function asCursor(value: unknown): Cursor {
  const out: Cursor = { signals: {} };
  if (!value || typeof value !== "object") return out;
  const signals = (value as Record<string, unknown>).signals;
  if (!signals || typeof signals !== "object") return out;
  for (const [key, s] of Object.entries(signals)) {
    const sig = s as Record<string, unknown>;
    if (
      typeof sig?.identity === "string" && finite(sig.at) &&
      finite(sig.reset) && finite(sig.budget) && Array.isArray(sig.scopes) &&
      sig.scopes.every((x) => typeof x === "string") &&
      (sig.epoch === undefined || finite(sig.epoch)) &&
      (sig.detail === undefined || typeof sig.detail === "string") &&
      (sig.version === undefined || finite(sig.version)) &&
      (sig.raw === undefined || finite(sig.raw))
    ) {
      out.signals[key] = {
        identity: sig.identity,
        at: sig.at,
        reset: sig.reset,
        budget: sig.budget,
        scopes: sig.scopes as string[],
        ...(finite(sig.epoch) ? { epoch: sig.epoch } : {}),
        ...(typeof sig.detail === "string" ? { detail: sig.detail } : {}),
        ...(sig.withdrawn === true ? { withdrawn: true as const } : {}),
        ...(finite(sig.version) ? { version: sig.version } : {}),
        ...(finite(sig.raw) ? { raw: sig.raw } : {}),
      };
    }
  }
  return out;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + "Z";
const hours = (ms: number) => Math.round(ms / 360_000) / 10;

export interface WindowAssessment {
  window: WindowConfig;
  result: Forecast;
}

export interface PoolAssessment {
  pool: PoolConfig;
  budget?: WindowAssessment;
  constraints: WindowAssessment[];
  /** Zakres może korzystać z nadwyżki swojego okna budżetu. */
  surplus: boolean;
  /**
   * Stan zakresu. `nieznany` (brak wiarygodnego pomiaru) jest jawnie odróżniony
   * od `wyczerpane` i od `nadwyzka`; w stanie nieznanym nigdy nie ma sugestii.
   */
  state: PoolState;
  reason?: string;
}

/** Okazja: jedno okno budżetu z nadwyżką i zakresy, które mogą z niej korzystać. */
export interface Opportunity {
  window: WindowAssessment;
  pools: PoolAssessment[];
  /** Pominięte zakresy tego okna (np. wyczerpane własne ograniczenie). */
  skipped: PoolAssessment[];
  /** Budżet (pp) do resetu, wspólny dla wszystkich zakresów (w dół, do treści). */
  budget: number;
  /** Budżet bez zaokrąglenia: do porównań z progami (`zmiana`). */
  raw: number;
}

export type PoolState = WindowState | "bez-sygnalow";

const STATE_LABEL: Record<PoolState, string> = {
  nadwyzka: "NADWYŻKA",
  brak: "BRAK NADWYŻKI",
  wyczerpane: "WYCZERPANE",
  nieznany: "LIMIT NIEZNANY",
  "bez-sygnalow": "BEZ SYGNAŁÓW",
};

/** Najpierw pewny fakt wyczerpania, potem niewiedza, potem brak nadwyżki. */
function worstState(windows: WindowAssessment[]): WindowState {
  for (const s of ["wyczerpane", "nieznany", "brak"] as const) {
    if (windows.some((w) => w.result.state === s)) return s;
  }
  return "nadwyzka";
}

/**
 * Osobne, krótkie pola sygnału przy oknach ciszy: czas poza ciszą do resetu i
 * początek najbliższej ciszy przed nim (twardy stop). Osobno, bo długie pole
 * `okno` formatter skraca. Bez okien puste.
 */
function pauseFields(r: Forecast, p: Params): Record<string, string> {
  if (r.usefulMs === undefined) return {};
  const zone = p.pauses?.[0]?.zone ?? "UTC";
  const out: Record<string, string> = {
    czas_uzyteczny: `${hours(r.usefulMs)} h do resetu (bez okien ciszy)`,
  };
  if (r.pauseStart) {
    out.cisza_od = `${
      formatLocal(r.pauseStart, zone)
    } – twardy stop: nie zaczynaj pracy, która nie skończy się przed nią`;
  }
  return out;
}

/** Ocena każdego fizycznego okna (raz, niezależnie od liczby zakresów). */
export function assessWindows(
  config: LimitsConfig,
  history: History,
  readings: Map<string, Reading[]>,
  now: number,
): Map<string, WindowAssessment> {
  const p = config.params;
  const out = new Map<string, WindowAssessment>();
  for (const w of config.windows) {
    const list = w.measures.flatMap((m) =>
      readings.get(`${m.collector}:${m.key}`) ?? []
    );
    const wh = history.windows[w.name];
    const own = wh?.identity === w.identity ? wh : undefined;
    const measure = measureWindow(list, own?.seen, now, p);
    const result = w.role === "budzet"
      ? forecast(own?.current, own?.closed ?? [], measure, now, p)
      : limit(own?.current, measure, now, p);
    out.set(w.name, { window: w, result });
  }
  return out;
}

export function assessPool(
  pool: PoolConfig,
  windows: Map<string, WindowAssessment>,
): PoolAssessment {
  if (pool.kind !== "subskrypcja") {
    return {
      pool,
      constraints: [],
      surplus: false,
      state: "bez-sygnalow",
      reason: pool.kind === "przedplata"
        ? "środki przedpłacone: bez sygnałów"
        : "płatne API: bez sygnałów",
    };
  }
  const budget = windows.get(pool.budget!)!;
  const constraints = pool.constraints.map((c) => windows.get(c)!);
  const all = [budget, ...constraints];
  const state = worstState(all);
  let reason: string | undefined;
  const bad = all.find((w) => w.result.state === state && !w.result.ok);
  if (bad) reason = `${bad.window.name}: ${bad.result.reason}`;
  else if (!pool.work.length) {
    reason = "brak przypisanych typów pracy: bez sugestii i bez sygnału";
  }
  return {
    pool,
    budget,
    constraints,
    surplus: !reason && state === "nadwyzka",
    state,
    ...(reason ? { reason } : {}),
  };
}

/** Okazje pogrupowane po oknie budżetu: budżet okna podany raz. */
export function opportunities(
  windows: Map<string, WindowAssessment>,
  pools: PoolAssessment[],
): Opportunity[] {
  const out: Opportunity[] = [];
  for (const w of windows.values()) {
    if (w.window.role !== "budzet" || !w.result.ok) continue;
    const users = pools.filter((a) => a.pool.budget === w.window.name);
    const ok = users.filter((a) => a.surplus);
    if (!ok.length) continue;
    out.push({
      window: w,
      pools: ok,
      skipped: users.filter((a) => !a.surplus),
      budget: Math.floor(rawReserve(w)!),
      raw: rawReserve(w)!,
    });
  }
  return out;
}

function windowLine(w: WindowAssessment, now: number): string {
  const r = w.result;
  return `${w.window.name} [${w.window.role}, ${
    STATE_LABEL[r.state].toLowerCase()
  }]: ${r.used === undefined ? "—" : percent(r.used)}, reset ${
    r.reset ? `${iso(r.reset)} (za ${hours(r.reset - now)} h)` : "—"
  }${r.ratePerDay !== undefined ? `, tempo ${r.ratePerDay} pp/dobę` : ""}${
    r.projected !== undefined ? `, prognoza ${r.projected}%` : ""
  }${r.reserve !== undefined ? `, rezerwa ${r.reserve} pp` : ""}${
    r.historyHours !== undefined
      ? `, historia ${r.historyHours} h (pokrycie ${r.coverage})`
      : ""
  }${
    r.usefulMs !== undefined
      ? `, poza ciszą do resetu ${hours(r.usefulMs)} h${
        r.pauseStart ? ` (cisza od ${iso(r.pauseStart)})` : ""
      }`
      : ""
  }${r.ok ? "" : ` – ${r.reason}`}`;
}

function statusLines(
  windows: Map<string, WindowAssessment>,
  pools: PoolAssessment[],
  now: number,
): string[] {
  return [
    "okna:",
    ...[...windows.values()].map((w) => `  ${windowLine(w, now)}`),
    "zakresy:",
    ...pools.map((a) =>
      `  ${a.pool.name} (${a.pool.kind}; ${a.pool.hosts.join(", ")}${
        a.pool.budget
          ? `; budżet ${a.pool.budget}${
            a.pool.constraints.length
              ? `, ograniczenia ${a.pool.constraints.join(", ")}`
              : ""
          }`
          : ""
      }): ${STATE_LABEL[a.state]}${a.reason ? ` – ${a.reason}` : ""}`
    ),
  ];
}

/** Dane do ponownej oceny okazji tuż przed wysyłką. */
interface Check {
  window: string;
  identity: string;
  reset: number;
  budget: number;
  /** Budżet bez zaokrąglenia (brak – dostawa sprzed tej zmiany). */
  raw?: number;
  scopes: string[];
  /** Licznik zmian konta okna (brak – dostawa sprzed tej zmiany). */
  epoch?: number;
  /**
   * Zakresy z modelami, hostami, pracami i przypisanymi oknami (budżet i
   * ograniczenia); brak – dostawa sprzed tej zmiany.
   */
  detail?: string;
  /**
   * Każde okno zgłoszenia (budżet i ograniczenia zgłoszonych zakresów):
   * tożsamość, licznik konta, reset i zapas w pp. Brak – dostawa sprzed tej
   * kontroli (wycofywana przy wysyłce).
   */
  windows?: Record<string, CheckWindow>;
}

interface CheckWindow {
  identity: string;
  epoch: number;
  reset: number;
  /** Zapas w pp (w dół, jak w treści). */
  reserve: number;
  /** Zapas bez zaokrąglenia (brak – dostawa sprzed tej zmiany). */
  raw?: number;
}

function parseCheckWindow(w: unknown): w is CheckWindow {
  const x = w as CheckWindow;
  return typeof x === "object" && x !== null &&
    typeof x.identity === "string" && finite(x.epoch) && finite(x.reset) &&
    finite(x.reserve) && (x.raw === undefined || finite(x.raw));
}

/** Zapas okna w pp bez zaokrąglenia: do porównań z progami. */
const rawReserve = (w: WindowAssessment): number | undefined =>
  w.result.reserveRaw ?? w.result.reserve;

/** Zapas okna w pp do treści (w dół), jak budżet zgłoszenia. */
const reserveOf = (w: WindowAssessment): number | undefined => {
  const r = rawReserve(w);
  return r === undefined ? undefined : Math.floor(r);
};

/**
 * Treść zgłoszenia poza budżetem: zakresy z modelami, hostami, typami prac i
 * przypisanymi oknami – budżetem i listą ograniczeń (posortowane, więc
 * kolejność w pliku nie ma znaczenia). Każda zmiana przypisania okien do puli
 * to inna treść, nawet gdy to samo okno dalej używa inna pula.
 */
function scopeDetail(pools: PoolAssessment[]): string {
  return JSON.stringify(
    pools.map((a) => [
      a.pool.name,
      a.pool.models,
      [...a.pool.hosts].sort(),
      [...a.pool.work].sort(),
      a.pool.budget ?? "",
      [...a.pool.constraints].sort(),
    ]).sort((x, y) => x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0),
  );
}

function parseCheck(text: string): Check | null {
  try {
    const c = JSON.parse(text);
    return typeof c?.window === "string" && typeof c.identity === "string" &&
        finite(c.reset) && finite(c.budget) && Array.isArray(c.scopes) &&
        c.scopes.every((x: unknown) => typeof x === "string") &&
        (c.epoch === undefined || finite(c.epoch)) &&
        (c.detail === undefined || typeof c.detail === "string") &&
        (c.windows === undefined ||
          (typeof c.windows === "object" && c.windows !== null &&
            !Array.isArray(c.windows) &&
            Object.values(c.windows).every(parseCheckWindow)))
      ? c
      : null;
  } catch {
    return null;
  }
}

/**
 * Pilnuje konta okna: znacznik konta każdego wiarygodnego odczytu (świeżego,
 * poprawnego, nieobciętego – patrz {@link trusted}) porównany z zapamiętanym
 * dla tego pomiaru. Odczyt nieświeży, błędny albo obcięty nie zmienia ani
 * znacznika, ani historii. Nowy pomiar (albo historia sprzed tej
 * funkcji) – znacznik przyjęty bez zerowania. Inny znacznik (także pojawienie
 * się albo zniknięcie znacznika) – inne konto: zimny start historii i nowy
 * licznik `epoch`, który unieważnia wcześniejsze zgłoszenia.
 */
function sameAccount(
  wh: WindowHistory,
  list: Reading[],
  now: number,
  p: Params,
): WindowHistory {
  const seen: Record<string, string | null> = {};
  for (const r of list) {
    if (trusted(r, now, p)) seen[r.ref] = r.account ?? null;
  }
  const known = wh.accounts ?? {};
  const changed = Object.entries(seen).some(([ref, tag]) =>
    ref in known && known[ref] !== tag
  );
  if (!changed) return { ...wh, accounts: { ...known, ...seen } };
  return {
    ...(wh.identity !== undefined ? { identity: wh.identity } : {}),
    closed: [],
    accounts: { ...known, ...seen },
    epoch: (wh.epoch ?? 0) + 1,
  };
}

/**
 * Zapamiętuje najnowszy wiarygodny odczyt każdego pomiaru (przy tym samym
 * czasie – wyższe zużycie). Odczyt innego konta zastępuje poprzedni.
 */
function remember(
  seen: Record<string, SeenReading> | undefined,
  list: Reading[],
  now: number,
  p: Params,
): Record<string, SeenReading> {
  const out = { ...seen };
  for (const r of list) {
    if (!trusted(r, now, p)) continue;
    const account = r.account ?? null;
    const prev = out[r.ref];
    if (
      prev && prev.account === account &&
      (r.measuredAt < prev.at ||
        (r.measuredAt === prev.at && r.usedPercent <= prev.used))
    ) continue;
    out[r.ref] = {
      at: r.measuredAt,
      used: r.usedPercent,
      reset: r.resetsAt,
      account,
    };
  }
  return out;
}

interface Assessment {
  windows: Map<string, WindowAssessment>;
  pools: PoolAssessment[];
  found: Opportunity[];
}

export class LimitsSource implements Source {
  readonly description: string;
  readonly separate = true;
  readonly noModelFilters = true;
  private readonly now: () => number;
  private file?: Promise<HistoryFile | undefined>;
  /** Historia w pamięci, gdy nie ma katalogu danych. */
  private memory = emptyHistory();

  constructor(
    readonly config: LimitsConfig,
    private readonly deps: LimitsDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.description = `limity: kolektory ${
      config.collectors.map((c) => c.name).join(", ")
    }; okna ${config.windows.map((w) => w.name).join(", ")}; zakresy ${
      config.pools.map((p) => p.name).join(", ")
    }`;
  }

  private store(): Promise<HistoryFile | undefined> {
    return this.file ??= historyFile(this.deps);
  }

  private async load(): Promise<History> {
    const file = await this.store();
    const history = file ? await file.load() : this.memory;
    for (const c of Object.values(history.collectors)) {
      c.discovered = c.discovered.map((d) =>
        typeof d === "string" ? safeDiscovered(d) : "wpis nieczytelny"
      );
    }
    return history;
  }

  private async collect(c: Collector, now: number): Promise<CollectorResult> {
    return c.type === "cache"
      ? await collectCache(c, now, this.deps.cache)
      : await collectUsage(c, now, {
        secret: this.deps.secret,
        fetch: this.deps.fetch,
        readTextFile: this.deps.readLoginFile,
      });
  }

  /**
   * Dwa kolektory cache wskazujące (np. przez dowiązanie) ten sam katalog to
   * jedno źródło: drugi dostaje błąd i nie daje odczytów.
   */
  private async sameSources(results: CollectorResult[]): Promise<void> {
    const real = this.deps.realPath ?? Deno.realPath;
    const seen = new Map<string, string>();
    for (const c of this.config.collectors) {
      if (c.type !== "cache") continue;
      let path: string;
      try {
        path = await real(c.dir);
      } catch {
        continue;
      }
      const other = seen.get(path);
      const r = results.find((x) => x.name === c.name)!;
      if (other) {
        r.readings = [];
        r.error =
          `to samo źródło co kolektor ${other} (jedno źródło czytamy raz)`;
      } else seen.set(path, c.name);
    }
  }

  /**
   * Zbiera odczyty i dopisuje próbki do `history` (w miejscu). Zwraca też
   * chwilę po zebraniu odczytów: od niej liczy się świeżość i ocena (odczyt
   * kolektorów może trwać).
   */
  private async gather(
    history: History,
  ): Promise<{ readings: Map<string, Reading[]>; now: number }> {
    const start = this.now();
    const results = await Promise.all(
      this.config.collectors.map((c) => this.collect(c, start)),
    );
    await this.sameSources(results);
    const now = Math.max(start, this.now());
    const p = this.config.params;
    const readings = new Map<string, Reading[]>();
    for (const r of results) {
      const prev = history.collectors[r.name];
      // Wiarygodny = jak w ocenie okna, także po wieku pomiaru: odpowiedź z
      // samymi pomiarami starszymi niż `swiezosc` to nie zdrowy kolektor.
      const reliable = r.readings.filter((x) => trusted(x, now, p))
        .map((x) => x.measuredAt);
      const newest = reliable.length
        ? Math.max(...reliable, prev?.newest ?? 0)
        : prev?.newest;
      history.collectors[r.name] = {
        lastTry: now,
        ...(r.error ? {} : { lastOk: now }),
        ...(r.error
          ? { error: r.error, ...(prev?.lastOk ? { lastOk: prev.lastOk } : {}) }
          : {}),
        discovered: r.discovered.slice(0, 40),
        readings: r.readings.length,
        reliable: reliable.length,
        ...(newest !== undefined ? { newest } : {}),
      };
      for (const reading of r.readings) {
        const list = readings.get(reading.ref) ?? [];
        list.push(reading);
        readings.set(reading.ref, list);
      }
    }
    const names = new Set(this.config.windows.map((w) => w.name));
    for (const key of Object.keys(history.windows)) {
      if (!names.has(key)) delete history.windows[key];
    }
    for (const w of this.config.windows) {
      // Historia należy do tożsamości okna: inne źródło = zimny start.
      let wh = history.windows[w.name];
      if (!wh || wh.identity !== w.identity) {
        wh = history.windows[w.name] = { identity: w.identity, closed: [] };
      }
      const list = w.measures.flatMap((x) =>
        readings.get(`${x.collector}:${x.key}`) ?? []
      );
      // Odczyt odrzucony na dowolnym etapie (kolektor sam ze sobą, potem
      // zgodność kolektorów, w końcu brak przyszłego resetu) niczego w stanie
      // okna nie zmienia: znacznik konta, zerowanie historii i próbka dopiero
      // po pełnej walidacji.
      const m = measureWindow(list, wh.seen, now, p);
      if (!m.ok) continue;
      if (m.measure.reset === null || m.measure.reset <= now) continue;
      wh = history.windows[w.name] = sameAccount(wh, list, now, p);
      wh.seen = remember(wh.seen, list, now, p);
      addSample(wh, m.measure.at, m.measure.used, m.measure.reset);
    }
    return { readings, now };
  }

  /** Licznik zmian konta okna (0 – bez zmian albo stan sprzed tej funkcji). */
  private epoch(history: History, window: string): number {
    return history.windows[window]?.epoch ?? 0;
  }

  private assess(
    history: History,
    readings: Map<string, Reading[]>,
    now: number,
  ): Assessment {
    const windows = assessWindows(this.config, history, readings, now);
    const pools = this.config.pools.map((p) => assessPool(p, windows));
    return { windows, pools, found: opportunities(windows, pools) };
  }

  private expires(o: Opportunity, now: number): number {
    const resets = [
      o.window.result.reset!,
      ...o.pools.flatMap((a) =>
        a.constraints.flatMap((c) => c.result.reset ?? [])
      ),
    ];
    return Math.min(now + this.config.params.validityMs, ...resets);
  }

  private item(
    o: Opportunity,
    now: number,
    history: History,
  ): Item {
    const epoch = this.epoch(history, o.window.window.name);
    const p = this.config.params;
    const w = o.window;
    const r = w.result;
    const expires = this.expires(o, now);
    const fields: Record<string, string> = {
      okno: `${w.window.name}: zużyte ${percent(r.used!)}, reset ${
        iso(r.reset!)
      } (za ${
        hours(r.reset! - now)
      } h), tempo ${r.ratePerDay} pp/dobę (z zapasem ×${p.margin}), prognoza przy resecie ${r.projected}%, rezerwa ${r.reserve} pp ponad bufor ${p.buffer} pp`,
      ...pauseFields(r, p),
      budzet:
        `najwyżej ${o.budget} pp okna ${w.window.name} do resetu – łącznie dla wszystkich zakresów poniżej (budżetu nie mnoży się przez liczbę zakresów)`,
    };
    for (const a of o.pools) {
      const limits = a.constraints.map((c) =>
        `${c.window.name} zużyte ${
          percent(c.result.used!)
        }, najwyżej ${c.result.reserve} pp ponad bufor${
          c.result.reset ? ` do ${iso(c.result.reset)}` : ""
        }`
      );
      fields[`zakres ${a.pool.name}`] = `${a.pool.models}; hosty: ${
        a.pool.hosts.join(", ")
      }; prace: ${a.pool.work.join(" | ")} (tylko te typy pracy)${
        limits.length ? `; ograniczenia: ${limits.join("; ")}` : ""
      }`;
    }
    if (o.skipped.length) {
      fields.pominiete = o.skipped.map((a) =>
        `${a.pool.name} (${a.reason ?? STATE_LABEL[a.state]})`
      ).join("; ");
    }
    fields.wazny_do = iso(expires);
    const all = [w, ...o.pools.flatMap((a) => a.constraints)];
    const check: Check = {
      window: w.window.name,
      identity: w.window.identity,
      reset: r.reset!,
      budget: o.budget,
      scopes: o.pools.map((a) => a.pool.name),
      epoch,
      detail: scopeDetail(o.pools),
      windows: Object.fromEntries(
        all.map((x) => [
          x.window.name,
          {
            identity: x.window.identity,
            epoch: this.epoch(history, x.window.name),
            reset: x.result.reset!,
            reserve: x === w ? o.budget : reserveOf(x)!,
          },
        ]),
      ),
    };
    // Wartości surowe tylko do porównań z progami; ID dostawy z treści.
    const full: Check = {
      ...check,
      raw: o.raw,
      windows: Object.fromEntries(
        all.map((x) => [x.window.name, {
          ...check.windows![x.window.name],
          raw: x === w ? o.raw : rawReserve(x)!,
        }]),
      ),
    };
    return {
      ref: `okno ${w.window.name} (reset ${
        iso(r.reset!)
      }, budżet ${o.budget} pp)`,
      fields,
      text: "",
      expires,
      check: JSON.stringify(full),
      checkId: JSON.stringify(check),
    };
  }

  /**
   * Czy okazja jest nowa wobec ostatniego zgłoszenia w tym oknie. `odstep` to
   * twardy limit częstości: także nowy reset nie daje sygnału przed jego
   * upływem. Potem nowy reset albo istotna zmiana (budżet wyższy o co najmniej
   * `zmiana` pp, nowy zakres, inne prace, modele lub hosty zakresów).
   */
  private fresh(
    o: Opportunity,
    prev: Signal | undefined,
    now: number,
    epoch: number,
  ) {
    const p = this.config.params;
    const reset = o.window.result.reset!;
    if (
      !prev || prev.identity !== o.window.window.identity ||
      (prev.epoch ?? 0) !== epoch
    ) return true;
    if (now - prev.at < p.spacingMs) return false;
    if (prev.withdrawn) return true;
    if (Math.abs(prev.reset - reset) > RESET_TOLERANCE_MS) return true;
    return o.raw - (prev.raw ?? prev.budget) >= p.change ||
      o.pools.some((a) => !prev.scopes.includes(a.pool.name)) ||
      (prev.detail !== undefined && prev.detail !== scopeDetail(o.pools));
  }

  async poll(cursor: unknown): Promise<PollResult> {
    const history = await this.load();
    const { readings, now } = await this.gather(history);
    const { windows, pools, found } = this.assess(history, readings, now);
    const prev = asCursor(cursor);
    const next: Cursor = { signals: {} };
    // Zapamiętane zgłoszenia do resetu, a także do upływu odstępu (twardy
    // limit częstości), i tylko dla bieżącej tożsamości (źródła i konta okna).
    const spacing = this.config.params.spacingMs;
    for (const [key, s] of Object.entries(prev.signals)) {
      const w = this.config.windows.find((x) => x.name === key);
      if (
        (s.reset > now || now - s.at < spacing) &&
        w?.identity === s.identity &&
        (s.epoch ?? 0) === this.epoch(history, key)
      ) next.signals[key] = s;
    }
    const items: Item[] = [];
    // W oknie ciszy sygnały nie powstają (historia i kursor jak zwykle).
    const silent = pausedAt(this.config.params.pauses, now) !== null;
    for (const o of silent ? [] : found) {
      const key = o.window.window.name;
      const epoch = this.epoch(history, key);
      const prev = next.signals[key];
      if (!this.fresh(o, prev, now, epoch)) continue;
      // Wersja ściśle rosnąca w obrębie okna, także przy tym samym zegarze.
      const last = prev?.version ?? prev?.at;
      const version = last !== undefined && last >= now ? last + 1 : now;
      items.push({ ...this.item(o, now, history), version });
      next.signals[key] = {
        identity: o.window.window.identity,
        at: now,
        reset: o.window.result.reset!,
        budget: o.budget,
        raw: o.raw,
        scopes: o.pools.map((a) => a.pool.name),
        epoch,
        detail: scopeDetail(o.pools),
        version,
      };
    }
    history.assessments = { status: statusLines(windows, pools, now) };
    history.assessedAt = now;
    await (await this.store())?.save(history);
    return {
      items,
      cursor: next,
      notes: [],
      more: false,
      heading: "Nadwyżka limitów przed resetem",
      ...(items.length
        ? {
          info: [
            "Każdy sygnał ma termin ważności (wazny_do). Przed rozpoczęciem pracy ponownie sprawdź świeży odczyt limitu tego okna (zużycie i termin resetu). Nie zaczynaj, jeśli termin ważności minął, reset się zmienił albo zużycie przekracza podane wartości. Budżet okna jest jeden dla wszystkich wymienionych zakresów. To tylko rekomendacja; czujka niczego nie uruchamia.",
          ],
        }
        : {}),
    };
  }

  /**
   * Tuż przed wysyłką (także przy ponowieniu po awarii): świeży odczyt i ocena
   * na kopii historii (bez zapisu). Powód wycofania albo `null`.
   */
  async revalidate(text: string): Promise<string | null> {
    const check = parseCheck(text);
    if (!check) return "nieczytelne dane sygnału";
    const history = structuredClone(await this.load());
    const { readings, now } = await this.gather(history);
    const { windows, found } = this.assess(history, readings, now);
    const w = windows.get(check.window);
    if (!w || w.window.identity !== check.identity) {
      return `zmieniło się źródło okna ${check.window}`;
    }
    if ((check.epoch ?? 0) !== this.epoch(history, check.window)) {
      return `zmieniło się konto okna ${check.window}`;
    }
    // Każde okno zgłoszenia (budżet i ograniczenia): źródło, konto i reset
    // muszą się zgadzać, a zapas ograniczenia nie może istotnie spaść.
    if (!check.windows) return "dane sygnału sprzed kontroli ograniczeń";
    for (const [name, c] of Object.entries(check.windows)) {
      const x = windows.get(name);
      if (!x || x.window.identity !== c.identity) {
        return `zmieniło się źródło okna ${name}`;
      }
      if (c.epoch !== this.epoch(history, name)) {
        return `zmieniło się konto okna ${name}`;
      }
      if (!x.result.ok) {
        return name === check.window
          ? `okno ${name} nie ma już nadwyżki (${x.result.reason})`
          : `ograniczenie ${name}: ${x.result.reason}`;
      }
      if (
        x.result.reset === undefined ||
        Math.abs(x.result.reset - c.reset) > RESET_TOLERANCE_MS
      ) return `zmienił się termin resetu okna ${name}`;
      if (name === check.window) continue;
      const left = rawReserve(x);
      if (
        left === undefined ||
        (c.raw ?? c.reserve) - left >= this.config.params.change
      ) {
        return `zapas ograniczenia ${name} spadł z ${c.reserve} do ${
          reserveOf(x) ?? "nieznanego"
        } pp`;
      }
    }
    const o = found.find((x) => x.window.window.name === check.window);
    if (!o) {
      return `okno ${check.window} nie ma już nadwyżki (${
        w.result.ok ? "żaden zakres nie ma zapasu" : w.result.reason
      })`;
    }
    if (Math.abs(o.window.result.reset! - check.reset) > RESET_TOLERANCE_MS) {
      return `zmienił się termin resetu okna ${check.window}`;
    }
    // Drobny spadek (poniżej progu `zmiana`) to szum tempa, nie powód do
    // wycofania: bot i tak sprawdza świeży odczyt przed pracą.
    if ((check.raw ?? check.budget) - o.raw >= this.config.params.change) {
      return `budżet okna ${check.window} spadł z ${check.budget} do ${o.budget} pp`;
    }
    const lost = check.scopes.filter((s) =>
      !o.pools.some((a) => a.pool.name === s)
    );
    if (lost.length) return `zakres ${lost.join(", ")} stracił zapas`;
    // Zestaw okien zgłoszenia (budżet i ograniczenia zgłoszonych zakresów)
    // taki sam jak teraz: inne przypisanie okien to inna treść.
    const assigned = new Set([
      check.window,
      ...o.pools.flatMap((a) => a.constraints.map((c) => c.window.name)),
    ]);
    const reported = Object.keys(check.windows);
    if (
      reported.length !== assigned.size ||
      reported.some((n) => !assigned.has(n))
    ) {
      return `zmieniły się okna przypisane do zakresów okna ${check.window}`;
    }
    // Inne zakresy, prace, modele albo hosty niż w zgłoszeniu (także dostawa
    // sprzed tej kontroli): stara treść wycofana, nowa powstaje zwykłą drogą.
    if (check.detail !== scopeDetail(o.pools)) {
      return `zmieniły się zakresy lub prace okna ${check.window}`;
    }
    return null;
  }

  /**
   * Dostawa wycofana albo porzucona: zgłoszenie kursora, które ją zgłosiło,
   * oznaczone jako wycofane. Przy dostawie z wersją – tylko zgłoszenie tej
   * samej wersji (nowsze zgłoszenie o tej samej treści zostaje); bez wersji
   * (dostawa sprzed wersjonowania) – to samo okno, źródło, konto, reset,
   * budżet i zakresy.
   */
  withdraw(cursor: unknown, text: string, version?: number): unknown {
    const check = parseCheck(text);
    const c = asCursor(cursor);
    const s = check ? c.signals[check.window] : undefined;
    if (version !== undefined) {
      if (!s || s.version !== version) return cursor;
      s.withdrawn = true;
      return c;
    }
    if (
      !check || !s || s.identity !== check.identity ||
      (s.epoch ?? 0) !== (check.epoch ?? 0) ||
      Math.abs(s.reset - check.reset) > RESET_TOLERANCE_MS ||
      s.budget !== check.budget || s.detail !== check.detail ||
      s.scopes.join("\n") !== check.scopes.join("\n")
    ) return cursor;
    s.withdrawn = true;
    return c;
  }

  /**
   * Próba na sucho (`czujka-botow test`): bieżące odczyty i zapisana historia,
   * bez zapisu i bez deduplikacji. Zwraca okazje, które dałyby sygnał teraz.
   */
  async dryRun(): Promise<{ items: Item[]; lines: string[] }> {
    const history = structuredClone(await this.load());
    const { readings, now } = await this.gather(history);
    const { windows, pools, found } = this.assess(history, readings, now);
    return {
      items: found.map((o) => this.item(o, now, history)),
      lines: [
        ...this.collectorLines(history, now),
        ...statusLines(windows, pools, now),
      ],
    };
  }

  async recent(): Promise<Item[]> {
    return (await this.dryRun()).items;
  }

  endpoints(): Promise<string[]> {
    return Promise.resolve(
      this.config.collectors.flatMap((c) =>
        c.type === "usage" ? [usageEndpoint(c)] : []
      ),
    );
  }

  /** Ścieżki czytane poza katalogiem botów (do uprawnień usługi). */
  readPaths(): string[] {
    return this.config.collectors.flatMap((c) =>
      c.type === "cache" ? [c.dir] : c.auth.type === "plik" ? [c.auth.path] : []
    );
  }

  /** Zdrowie kolektorów i ostatnia ocena z zapisanej historii (bez sieci). */
  async report(): Promise<string[]> {
    const now = this.now();
    let history: History;
    try {
      history = await this.load();
    } catch (error) {
      return [
        `historia limitów nieczytelna: ${
          error instanceof Error ? error.message : error
        }`,
      ];
    }
    const lines = this.collectorLines(history, now);
    if (history.assessedAt) {
      lines.push(`ocena z ${iso(history.assessedAt)}:`);
      for (const line of history.assessments.status ?? []) {
        lines.push(`  ${line}`);
      }
    } else lines.push("okna i zakresy: jeszcze nie oceniane");
    return lines;
  }

  /**
   * Osobno stan odczytu (czy plik/odpowiedź dało się przeczytać) i wiek
   * najnowszego wiarygodnego pomiaru: udany odczyt starych danych to PROBLEM.
   */
  private collectorLines(history: History, now: number): string[] {
    const fresh = this.config.params.freshMs;
    const lines: string[] = [];
    for (const c of this.config.collectors) {
      const h = history.collectors[c.name];
      if (!h) {
        lines.push(`kolektor ${c.name} (${c.type}): jeszcze nie uruchomiony`);
        continue;
      }
      const read = !h.error && h.lastOk !== undefined && h.lastOk === h.lastTry;
      const measured = h.newest !== undefined && now - h.newest <= fresh;
      // Udana odpowiedź bez ani jednego świeżego odczytu to nie zdrowie, nawet
      // gdy wcześniejszy pomiar jest jeszcze w oknie świeżości.
      const stale = read && h.reliable === 0;
      lines.push(
        `kolektor ${c.name} (${c.type}): ${
          stale
            ? `PROBLEM (odpowiada, ${
              h.readings ? "dane nieświeże" : "brak odczytów okien"
            })`
            : read && measured
            ? "zdrowy"
            : "PROBLEM"
        }; odczyt ${read ? "udany" : "nieudany"} (ostatnia próba ${
          iso(h.lastTry)
        }, ostatni sukces ${
          h.lastOk ? iso(h.lastOk) : "—"
        }); najnowszy wiarygodny pomiar ${
          h.newest === undefined
            ? "— (brak)"
            : `${iso(h.newest)} (${
              Math.round((now - h.newest) / 60_000)
            } min temu${measured ? "" : ", nieświeży"})`
        }; odczytów okien ${h.readings}${h.error ? `; błąd: ${h.error}` : ""}`,
      );
      for (const d of h.discovered) lines.push(`  ${d}`);
    }
    return lines;
  }
}

async function historyFile(deps: LimitsDeps): Promise<HistoryFile | undefined> {
  if (!deps.dataDir || !deps.watchId) return undefined;
  return new HistoryFile(
    `${deps.dataDir}/limity/${await digest(deps.watchId)}.json`,
  );
}

export function parseLimits(raw: Record<string, unknown>): LimitsConfig {
  return parseLimitsConfig(raw);
}

export function limitsSecretKeys(config: LimitsConfig): string[] {
  return config.collectors.flatMap((c) =>
    c.type === "usage" && c.auth.type === "flota"
      ? [c.auth.loginKey, c.auth.passwordKey]
      : []
  );
}
