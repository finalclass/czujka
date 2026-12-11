/**
 * Źródło `limity`: co przebieg zbiera bieżące limity subskrypcji z kolektorów,
 * dopisuje próbki do trwałej historii (próbki nie budzą bota) i budzi wątek
 * tylko wtedy, gdy ostrożna prognoza pokazuje realną nadwyżkę przed resetem w
 * puli, która ma przypisane dozwolone typy pracy. To wyłącznie rekomendacja:
 * czujka niczego nie uruchamia.
 */
import { digest } from "../hash.ts";
import {
  type Collector,
  type LimitsConfig,
  parseLimitsConfig,
  type PoolConfig,
} from "../limity/konfig.ts";
import {
  type CacheDeps,
  collectCache,
  type CollectorResult,
  collectUsage,
  type Reading,
  usageEndpoint,
} from "../limity/kolektory.ts";
import {
  addSample,
  emptyHistory,
  type History,
  HistoryFile,
  RESET_TOLERANCE_MS,
} from "../limity/historia.ts";
import {
  combine,
  type Forecast,
  forecast,
  limit,
  type WindowState,
} from "../limity/prognoza.ts";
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
}

interface Signal {
  at: number;
  reset: number;
}

interface Cursor {
  /** Ostatni sygnał dla `<pula>/<okno>`. */
  signals: Record<string, Signal>;
}

function asCursor(value: unknown): Cursor {
  const out: Cursor = { signals: {} };
  if (!value || typeof value !== "object") return out;
  const signals = (value as Record<string, unknown>).signals;
  if (!signals || typeof signals !== "object") return out;
  for (const [key, s] of Object.entries(signals)) {
    const sig = s as Record<string, unknown>;
    if (
      typeof sig?.at === "number" && Number.isFinite(sig.at) &&
      typeof sig.reset === "number" && Number.isFinite(sig.reset)
    ) out.signals[key] = { at: sig.at, reset: sig.reset };
  }
  return out;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + "Z";
const hours = (ms: number) => Math.round(ms / 360_000) / 10;

export interface PoolAssessment {
  pool: PoolConfig;
  windows: { name: string; role: string; result: Forecast }[];
  /** Pula daje sygnał (przed deduplikacją). */
  surplus: boolean;
  /**
   * Stan puli. `nieznany` (brak wiarygodnego pomiaru) jest jawnie odróżniony
   * od `wyczerpane` i od `nadwyzka`; w stanie nieznanym nigdy nie ma sugestii.
   */
  state: PoolState;
  reason?: string;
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
function poolState(windows: { result: Forecast }[]): WindowState {
  for (const s of ["wyczerpane", "nieznany", "brak"] as const) {
    if (windows.some((w) => w.result.state === s)) return s;
  }
  return "nadwyzka";
}

export function assessPool(
  pool: PoolConfig,
  history: History,
  readings: Map<string, Reading[]>,
  now: number,
  config: LimitsConfig,
): PoolAssessment {
  const p = config.params;
  const windows = pool.windows.map((w) => {
    const list = w.measures.flatMap((m) =>
      readings.get(`${m.collector}:${m.key}`) ?? []
    );
    const measure = combine(list, now, p);
    const wh = history.windows[`${pool.name}/${w.name}`];
    const result = w.role === "prognoza"
      ? forecast(wh?.current, wh?.closed ?? [], measure, now, p)
      : limit(measure, now, p);
    return { name: w.name, role: w.role, result };
  });
  let reason: string | undefined;
  let state: PoolState = poolState(windows);
  if (pool.kind !== "subskrypcja") {
    state = "bez-sygnalow";
    reason = pool.kind === "przedplata"
      ? "środki przedpłacone: bez sygnałów"
      : "płatne API: bez sygnałów";
  } else {
    const bad = windows.find((w) => w.result.state === state && !w.result.ok);
    if (bad) reason = `${bad.name}: ${bad.result.reason}`;
    else if (!pool.work.length) {
      reason = "brak przypisanych typów pracy: bez sugestii i bez sygnału";
    }
  }
  return {
    pool,
    windows,
    surplus: !reason && state === "nadwyzka",
    state,
    ...(reason ? { reason } : {}),
  };
}

function statusLines(a: PoolAssessment, now: number): string[] {
  const head = `${a.pool.name} (${a.pool.kind}; ${a.pool.hosts.join(", ")}): ${
    STATE_LABEL[a.state]
  }${a.reason ? ` – ${a.reason}` : ""}`;
  return [
    head,
    ...a.windows.map(({ name, role, result: r }) =>
      `  ${name} [${role}, ${STATE_LABEL[r.state].toLowerCase()}]: ${
        r.used === undefined ? "—" : `${r.used}%`
      }, reset ${
        r.reset ? `${iso(r.reset)} (za ${hours(r.reset - now)} h)` : "—"
      }${r.ratePerDay !== undefined ? `, tempo ${r.ratePerDay} pp/dobę` : ""}${
        r.projected !== undefined ? `, prognoza ${r.projected}%` : ""
      }${r.reserve !== undefined ? `, rezerwa ${r.reserve} pp` : ""}${
        r.historyHours !== undefined
          ? `, historia ${r.historyHours} h (pokrycie ${r.coverage})`
          : ""
      }${r.ok ? "" : ` – ${r.reason}`}`
    ),
  ];
}

export class LimitsSource implements Source {
  readonly description: string;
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
    }; pule ${config.pools.map((p) => p.name).join(", ")}`;
  }

  private store(): Promise<HistoryFile | undefined> {
    return this.file ??= historyFile(this.deps);
  }

  private async load(): Promise<History> {
    const file = await this.store();
    return file ? await file.load() : this.memory;
  }

  private async collect(c: Collector): Promise<CollectorResult> {
    return c.type === "cache"
      ? await collectCache(c, this.deps.cache)
      : await collectUsage(c, {
        secret: this.deps.secret,
        fetch: this.deps.fetch,
      });
  }

  /** Zbiera odczyty i dopisuje próbki do `history` (w miejscu). */
  private async gather(
    history: History,
    now: number,
  ): Promise<Map<string, Reading[]>> {
    const results = await Promise.all(
      this.config.collectors.map((c) => this.collect(c)),
    );
    const readings = new Map<string, Reading[]>();
    for (const r of results) {
      const prev = history.collectors[r.name];
      history.collectors[r.name] = {
        lastTry: now,
        ...(r.error ? {} : { lastOk: now }),
        ...(r.error
          ? { error: r.error, ...(prev?.lastOk ? { lastOk: prev.lastOk } : {}) }
          : {}),
        discovered: r.discovered.slice(0, 40),
        readings: r.readings.length,
      };
      for (const reading of r.readings) {
        readings.set(reading.ref, [reading]);
      }
    }
    const p = this.config.params;
    for (const pool of this.config.pools) {
      for (const w of pool.windows) {
        if (w.role !== "prognoza") continue;
        const m = combine(
          w.measures.flatMap((x) =>
            readings.get(`${x.collector}:${x.key}`) ?? []
          ),
          now,
          p,
        );
        if (!m.ok || m.measure.reset === null || m.measure.reset <= now) {
          continue;
        }
        const key = `${pool.name}/${w.name}`;
        const wh = history.windows[key] ??= { closed: [] };
        addSample(wh, m.measure.at, m.measure.used, m.measure.reset);
      }
    }
    return readings;
  }

  private assess(
    history: History,
    readings: Map<string, Reading[]>,
    now: number,
  ): PoolAssessment[] {
    return this.config.pools.map((pool) =>
      assessPool(pool, history, readings, now, this.config)
    );
  }

  private item(
    a: PoolAssessment,
    now: number,
  ): { item: Item; expires: number } {
    const p = this.config.params;
    const forecasts = a.windows.filter((w) => w.role === "prognoza");
    const limits = a.windows.filter((w) => w.role === "ograniczenie");
    const resets = a.windows.flatMap((w) => w.result.reset ?? []);
    const expires = Math.min(now + p.validityMs, ...resets);
    const tight = forecasts.reduce((x, y) =>
      (y.result.reserve ?? 0) < (x.result.reserve ?? 0) ? y : x
    );
    const fields: Record<string, string> = {
      modele: a.pool.models,
      hosty: a.pool.hosts.join(", "),
    };
    for (const w of forecasts) {
      const r = w.result;
      fields[`okno ${w.name}`] = `zużyte ${r.used}%, reset ${
        iso(r.reset!)
      } (za ${
        hours(r.reset! - now)
      } h), tempo ${r.ratePerDay} pp/dobę (z zapasem ×${p.margin}), prognoza przy resecie ${r.projected}%, rezerwa ${r.reserve} pp ponad bufor ${p.buffer} pp`;
    }
    for (const w of limits) {
      const r = w.result;
      fields[`ograniczenie ${w.name}`] = `zużyte ${r.used}%${
        r.reset ? `, reset ${iso(r.reset)}` : ""
      }; w tym oknie najwyżej ${r.reserve} pp ponad bufor`;
    }
    fields.budzet = `najwyżej ${
      Math.floor(tight.result.reserve!)
    } pp okna ${tight.name} do resetu${
      limits.length ? "; nie przekraczaj też ograniczeń powyżej" : ""
    }; okien się nie sumuje`;
    fields.prace = `${a.pool.work.join(" | ")} (tylko te typy pracy)`;
    fields.wazny_do = iso(expires);
    return {
      item: { ref: `pula ${a.pool.name}`, fields, text: "" },
      expires,
    };
  }

  private result(
    signals: { item: Item; expires: number }[],
    cursor: Cursor,
  ): PollResult {
    const expires = signals.length
      ? Math.min(...signals.map((s) => s.expires))
      : undefined;
    return {
      items: signals.map((s) => s.item),
      cursor,
      notes: [],
      more: false,
      heading: "Nadwyżka limitów przed resetem",
      ...(expires !== undefined
        ? {
          expires,
          info: [
            `Sygnał ważny do ${
              iso(expires)
            }. Przed rozpoczęciem pracy ponownie sprawdź świeży odczyt limitu tej puli (zużycie i termin resetu). Nie zaczynaj, jeśli termin ważności minął, reset się zmienił albo zużycie przekracza podane wartości. To tylko rekomendacja; czujka niczego nie uruchamia.`,
          ],
        }
        : {}),
    };
  }

  async poll(cursor: unknown): Promise<PollResult> {
    const now = this.now();
    const history = await this.load();
    const readings = await this.gather(history, now);
    const assessments = this.assess(history, readings, now);
    const prev = asCursor(cursor);
    const next: Cursor = { signals: {} };
    // Zapamiętane sygnały tylko do ich resetu.
    for (const [key, s] of Object.entries(prev.signals)) {
      if (s.reset > now) next.signals[key] = s;
    }
    const signals: { item: Item; expires: number }[] = [];
    const spacing = this.config.params.spacingMs;
    for (const a of assessments) {
      if (!a.surplus) continue;
      const windows = a.windows.filter((w) => w.role === "prognoza");
      const repeated = windows.every((w) => {
        const s = prev.signals[`${a.pool.name}/${w.name}`];
        return s && now - s.at < spacing &&
          Math.abs(s.reset - w.result.reset!) <= RESET_TOLERANCE_MS;
      });
      if (repeated) continue;
      signals.push(this.item(a, now));
      for (const w of windows) {
        next.signals[`${a.pool.name}/${w.name}`] = {
          at: now,
          reset: w.result.reset!,
        };
      }
    }
    history.assessments = Object.fromEntries(
      assessments.map((a) => [a.pool.name, statusLines(a, now)]),
    );
    history.assessedAt = now;
    await (await this.store())?.save(history);
    return this.result(signals, next);
  }

  /**
   * Próba na sucho (`czujka-botow test`): bieżące odczyty i zapisana historia,
   * bez zapisu i bez deduplikacji. Zwraca pule, które dałyby sygnał teraz.
   */
  async dryRun(): Promise<{ items: Item[]; lines: string[] }> {
    const now = this.now();
    const history = structuredClone(await this.load());
    const readings = await this.gather(history, now);
    const assessments = this.assess(history, readings, now);
    return {
      items: assessments.filter((a) => a.surplus).map((a) =>
        this.item(a, now).item
      ),
      lines: [
        ...this.collectorLines(history, now),
        ...assessments.flatMap((a) => statusLines(a, now)),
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

  /** Katalogi czytane poza katalogiem botów (do uprawnień usługi). */
  readPaths(): string[] {
    return this.config.collectors.flatMap((c) =>
      c.type === "cache" ? [c.dir] : []
    );
  }

  /** Zdrowie kolektorów i ostatnia ocena pul z zapisanej historii (bez sieci). */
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
      lines.push(`ocena pul z ${iso(history.assessedAt)}:`);
      for (const pool of this.config.pools) {
        for (const line of history.assessments[pool.name] ?? []) {
          lines.push(`  ${line}`);
        }
      }
    } else lines.push("pule: jeszcze nie oceniane");
    return lines;
  }

  private collectorLines(history: History, now: number): string[] {
    const fresh = this.config.params.freshMs;
    const lines: string[] = [];
    for (const c of this.config.collectors) {
      const h = history.collectors[c.name];
      if (!h) {
        lines.push(`kolektor ${c.name} (${c.type}): jeszcze nie uruchomiony`);
        continue;
      }
      const ok = h.lastOk !== undefined && now - h.lastOk <= fresh && !h.error;
      lines.push(
        `kolektor ${c.name} (${c.type}): ${
          ok ? "zdrowy" : "PROBLEM"
        }; ostatnia próba ${iso(h.lastTry)}, ostatni sukces ${
          h.lastOk ? iso(h.lastOk) : "—"
        }, odczytów okien ${h.readings}${h.error ? `; błąd: ${h.error}` : ""}`,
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
    c.type === "usage" ? [c.loginKey, c.passwordKey] : []
  );
}
