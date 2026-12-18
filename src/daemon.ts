/** Pętla demona: wczytuje pliki botów, uruchamia należne czujki, doręcza wybudzenia. */
import { type BrokenWatch, type Deps, parseBot, type Watch } from "./config.ts";
import {
  formatLocal,
  nextSlot,
  QUIET_RECHECK_MS,
  type QuietState,
  quietState,
} from "./czas.ts";
import { runChain } from "./filters/filter.ts";
import { type Interval, pausedAt } from "./okna_ciszy.ts";
import { digest } from "./hash.ts";
import { formatMessage, type Match, WAKE_CHARS } from "./message.ts";
import { redact } from "./secrets.ts";
import type {
  Delivery,
  State,
  StateStore,
  WatchState,
  Withdrawal,
} from "./state.ts";
import type { PollResult } from "./types.ts";
import { AwaitsAnswerError, type Waker } from "./wake.ts";

export const ITEM_LIMIT = 50;
/**
 * Najwyżej tyle porcji po {@link ITEM_LIMIT} w jednym przebiegu: lawina (np.
 * setki maili naraz albo nadrabianie po ciszy) daje jedno wybudzenie zamiast
 * wielu; dopiero nadmiar ponad to idzie w następnym.
 */
export const ROUNDS = 10;
export const TICK_MS = 5_000;
/** Co ile ponawiać wybudzenie wątku, który czeka na odpowiedź użytkownika. */
export const AWAITS_ANSWER_MS = 5 * 60_000;
/** Największe łączne wybudzenie z wybudzeń zebranych w oknie ciszy. */
export const BATCH_CHARS = 3 * WAKE_CHARS;
/** Separator wybudzeń w porcji po oknie ciszy. */
const BATCH_SEPARATOR = "\n\n---\n\n";

/** Treść wybudzenia: jedno – bez zmian, porcja – z nagłówkiem i separatorami. */
function batchText(watchId: string, batch: Delivery[]): string {
  if (batch.length === 1) return batch[0].text;
  return [
    `[czujka] ${watchId}: wybudzenia zebrane w oknie ciszy (${batch.length}), po kolei:`,
    ...batch.map((d) => d.text),
  ].join(BATCH_SEPARATOR);
}

export interface DaemonOptions {
  botsDir: string;
  store: StateStore;
  wake: Waker;
  deps: Deps;
  now?: () => number;
  log?: (line: string) => void;
  tickMs?: number;
}

interface BotFile {
  stamp: string;
  watches: Watch[];
  /** Czujki z błędem w ustawieniach: stoją, ich stan i wybudzenia zostają. */
  broken: BrokenWatch[];
  error?: string;
}

/** 1 min, 2, 4 … najwyżej 30 min. */
export function backoff(failures: number, baseMs = 60_000): number {
  return Math.min(30 * 60_000, baseMs * 2 ** Math.max(0, failures - 1));
}

function message(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(
    0,
    500,
  );
}

/**
 * ID z zawartości: ten sam przebieg (czujka, skrzynka, elementy, uwagi) daje to
 * samo ID. Elementy z danymi do ponownej oceny (sygnały limitów) wnoszą też te
 * dane: inna treść przy tym samym `ref` (np. nowy zakres przy tym samym
 * budżecie) to inna dostawa, a nie duplikat czekającej. ID pozostałych źródeł
 * się nie zmienia.
 */
export function deliveryId(
  watchId: string,
  result: PollResult,
): Promise<string> {
  const checks = result.items.flatMap((i) =>
    i.check !== undefined ? [i.checkId ?? i.check] : []
  );
  return digest(
    JSON.stringify([
      watchId,
      result.origin ?? "",
      result.items.map((i) => i.ref),
      result.notes,
      ...(checks.length ? [checks] : []),
    ]),
  );
}

/** Najwyżej tyle zaległych wycofań na czujkę (starsze i tak nic już nie znaczą). */
const MAX_WITHDRAWALS = 100;

/** Najwyżej tyle zapamiętanych doręczonych sygnałów na czujkę. */
const MAX_DELIVERED = 100;

/**
 * Klucz konkretnej wersji wpisu kolejki: gotowość do wysyłki i operacje w
 * toku dotyczą wersji, nie samego ID.
 */
const versionKey = (d: Delivery) => `${d.id}\u0000${d.version ?? ""}`;

/** Kursor nadrabiania po utracie stanu (`{ since }`): czujka jeszcze nie nadrobiła. */
function isRestore(cursor: unknown): boolean {
  return !!cursor && typeof cursor === "object" &&
    Object.keys(cursor).join() === "since";
}

/**
 * Kursor w trakcie nadrabiania (pole `catchUp`): zakres sprzed granicy nie jest
 * jeszcze wyczerpany.
 */
function catchingUp(cursor: unknown): boolean {
  return !!cursor && typeof cursor === "object" &&
    (cursor as Record<string, unknown>).catchUp !== undefined;
}

/**
 * Kolejne porcje źródła, dopóki ma więcej (najwyżej {@link ROUNDS}), złożone w
 * jeden wynik. Błąd w dalszej porcji nie przekreśla wcześniejszych: wynik kończy
 * się na ostatnim pewnym kursorze z `error`, jak przebieg przerwany w połowie.
 */
export async function pollRounds(
  watch: Watch,
  cursor: unknown,
  rounds = ROUNDS,
): Promise<PollResult> {
  const first = await watch.source.poll(cursor, ITEM_LIMIT);
  const out: PollResult = { ...first, items: [...first.items] };
  const origin = JSON.stringify(first.origin ?? null);
  for (let i = 1; i < rounds && out.more && !out.error; i++) {
    let next: PollResult;
    try {
      next = await watch.source.poll(out.cursor, ITEM_LIMIT);
    } catch (error) {
      out.error = error instanceof Error ? error.message : String(error);
      break;
    }
    // Inne pochodzenie (np. podmieniona skrzynka) to osobne wybudzenie.
    if (JSON.stringify(next.origin ?? null) !== origin) break;
    out.items.push(...next.items);
    out.cursor = next.cursor;
    out.more = next.more;
    out.error = next.error;
    for (const note of next.notes) {
      if (!out.notes.includes(note)) out.notes = [...out.notes, note];
    }
    for (const note of next.info ?? []) {
      if (!out.info?.includes(note)) out.info = [...(out.info ?? []), note];
    }
  }
  return out;
}

/** Sygnał przerwania przebiegu doręczania (katalog botów nieczytelny). */
const STOP = Symbol("stop");

/** Bot, do którego należy czujka (`bot/nazwa`). */
function botOf(watchId: string): string {
  return watchId.slice(0, watchId.lastIndexOf("/"));
}

export class Daemon {
  state!: State;
  private readonly files = new Map<string, BotFile>();
  /** Numer ostatnio rozpoczętego odczytu pliku bota (wszystkich botów). */
  private readSeq = 0;
  /** Numer odczytu, którego wynik przyjęto dla pliku bota. */
  private readonly readApplied = new Map<string, number>();
  /** Ostatni odczyt katalogu botów się udał: wolno kasować stan zniknięć. */
  private listed = false;
  private readonly running = new Map<string, Promise<void>>();
  private delivering: Promise<void> | undefined;
  /** Czujki z zapisanym w dzienniku kłopotem z ciszą (rodzaj kłopotu). */
  private readonly quietNotes = new Map<string, string>();
  /**
   * Ostatnio obliczona cisza czujki (klucz: obiekt czujki, więc przeładowanie
   * konfiguracji ją unieważnia). Do jej końca – przy nieznanym końcu do chwili
   * ponownego sprawdzenia – wynik nie jest liczony od nowa.
   */
  private readonly quietCache = new WeakMap<
    Watch,
    { from: number; state: QuietState }
  >();
  /**
   * Wersje wpisów kolejki już trwale zapisane ({@link versionKey}); tylko te
   * wolno wysyłać.
   */
  private readonly durable = new Set<string>();
  /** Ostatnio nadana wersja wpisu kolejki. */
  private lastVersion = 0;
  private lastBeat = 0;
  /** Trwa odzyskiwanie po utracie stanu: od kiedy czujki nadrabiają (ISO). */
  private recovery: string | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly tickMs: number;

  constructor(private readonly options: DaemonOptions) {
    this.now = options.now ?? Date.now;
    const log = options.log ?? ((line: string) => console.log(line));
    this.log = (line) => log(redact(line));
    this.tickMs = options.tickMs ?? TICK_MS;
  }

  async start(): Promise<void> {
    this.state = await this.options.store.load();
    this.recovery = await this.options.store.recovery();
    for (const d of this.state.deliveries) {
      this.durable.add(versionKey(d));
      this.lastVersion = Math.max(this.lastVersion, d.version ?? 0);
    }
  }

  /** Nowa, rosnąca wersja wpisu kolejki (zwykle chwila zgłoszenia). */
  private nextVersion(): number {
    this.lastVersion = Math.max(this.now(), this.lastVersion + 1);
    return this.lastVersion;
  }

  /** Ta wersja wpisu wciąż jest w kolejce (nie zastąpiona, nie usunięta). */
  private live(delivery: Delivery): boolean {
    return this.state.deliveries.includes(delivery);
  }

  /**
   * Stan czujki z migawki `ws` z aktualną listą zaległych wycofań (mogły
   * przybyć w trakcie przebiegu).
   */
  private withPending(id: string, ws: WatchState): WatchState {
    const { withdrawals: _, delivered: __, ...rest } = ws;
    const list = this.state.watches[id]?.withdrawals;
    const delivered = this.state.watches[id]?.delivered;
    return {
      ...rest,
      ...(list?.length ? { withdrawals: list } : {}),
      ...(delivered?.length ? { delivered } : {}),
    };
  }

  /** Ile razy doręczono sygnał o tym ID z treści. */
  private deliveredCount(watchId: string, base: string): number {
    return this.state.watches[watchId]?.delivered?.find((e) => e[0] === base)
      ?.[1] ?? 0;
  }

  /** Zapamiętuje doręczenie sygnału (zapis razem z usunięciem z kolejki). */
  private markDelivered(watchId: string, base: string): void {
    const ws = this.state.watches[watchId];
    if (!ws) return;
    const count = this.deliveredCount(watchId, base);
    this.state.watches[watchId] = {
      ...ws,
      delivered: [
        ...(ws.delivered ?? []).filter((e) => e[0] !== base),
        [base, count + 1] as [string, number],
      ].slice(-MAX_DELIVERED),
    };
  }

  /** Nakłada zaległe wycofania na kursor (źródło dopasowuje wersję). */
  private applyWithdrawals(
    watch: Watch,
    cursor: unknown,
    list: Withdrawal[] | undefined,
  ): unknown {
    if (!watch.source.withdraw) return cursor;
    for (const w of list ?? []) {
      cursor = watch.source.withdraw(cursor, w.check, w.version);
    }
    return cursor;
  }

  watches(): Watch[] {
    return [...this.files.values()].flatMap((f) => f.watches);
  }

  /** Czujka o tym ID w aktualnej konfiguracji. */
  current(id: string): Watch | undefined {
    return this.files.get(botOf(id))?.watches.find((w) => w.id === id);
  }

  /** Jedno tyknięcie; czeka na wszystko, co uruchomiło (wygodne w testach). */
  async tick(): Promise<void> {
    await this.reload();
    this.startDue();
    await Promise.all(this.running.values());
    await this.delivering;
  }

  async run(signal: AbortSignal): Promise<void> {
    await this.start();
    this.log(`czujka: start, katalog botów ${this.options.botsDir}`);
    while (!signal.aborted) {
      try {
        await this.reload();
        this.startDue();
      } catch (error) {
        this.log(`czujka: błąd pętli: ${message(error)}`);
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, this.tickMs);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  /** Wczytuje zmienione pliki czujki.toml; błędny plik wstrzymuje tylko czujki swojego bota. */
  async reload(): Promise<void> {
    const seen = new Set<string>();
    let changed = false;
    try {
      for await (const entry of Deno.readDir(this.options.botsDir)) {
        if (entry.name.startsWith(".") || entry.isFile) continue;
        const result = await this.loadBot(entry.name);
        if (result === null) continue;
        // Nieaktualny odczyt: obowiązuje wynik nowszego, czujki zostają.
        seen.add(entry.name);
        changed = result === true || changed;
      }
      this.listed = true;
      if (this.state.dirError) {
        delete this.state.dirError;
        changed = true;
      }
    } catch (error) {
      // Nie wiadomo, co zniknęło: niczego nie kasujemy, błąd widać w statusie.
      this.listed = false;
      const text = message(error);
      if (this.state.dirError !== text) {
        this.state.dirError = text;
        this.log(
          `czujka: nie można odczytać ${this.options.botsDir}: ${text}`,
        );
        changed = true;
      }
    }
    if (this.listed) {
      for (const bot of [...this.files.keys()]) {
        if (seen.has(bot)) continue;
        this.files.delete(bot);
        delete this.state.files[bot];
        changed = true;
        this.log(`czujka: usunięto czujki bota ${bot}`);
      }
      // Błąd pliku zapamiętany przed restartem, a pliku już nie ma.
      for (const bot of Object.keys(this.state.files)) {
        if (seen.has(bot)) continue;
        delete this.state.files[bot];
        changed = true;
      }
      changed = this.recover() || changed;
      changed = this.prune() || changed;
    }
    changed = this.plans() || changed;
    if (this.now() - this.lastBeat >= 60_000) {
      this.lastBeat = this.now();
      await this.options.store.beat(new Date(this.lastBeat).toISOString())
        .catch((error) =>
          this.log(`czujka: nie zapisano pulsu: ${message(error)}`)
        );
    }
    if (changed) await this.persist();
    await this.finishRecovery();
  }

  /**
   * Czyta plik czujki.toml jednego bota (zmiana wykrywana po skrócie treści, bo
   * mtime i rozmiar mogą się nie zmienić). Zwraca, czy coś się zmieniło,
   * `null`, gdy pliku nie ma, albo `"stale"`, gdy w trakcie odczytu przyjęto
   * wynik nowszego (wtedy ten odczyt niczego nie zmienia ani nie potwierdza).
   */
  private async loadBot(
    bot: string,
    seq = ++this.readSeq,
  ): Promise<boolean | null | "stale"> {
    const path = `${this.options.botsDir}/${bot}/czujki.toml`;
    // Odczyty jednego pliku mogą się nakładać (przeładowanie i sprawdzenie
    // przed wysyłką): wynik starszego nie zastępuje już przyjętego nowszego.
    // Każdy przyjęty wynik – treść, błąd składni, błąd odczytu, brak pliku –
    // unieważnia starsze odczyty.
    const stale = () => (this.readApplied.get(bot) ?? 0) > seq;
    let stamp: string;
    let text: string;
    try {
      text = await Deno.readTextFile(path);
      stamp = await digest(text);
    } catch (error) {
      if (stale()) return "stale";
      this.readApplied.set(bot, seq);
      if (error instanceof Deno.errors.NotFound) return null;
      return this.fileError(bot, path, error);
    }
    if (stale()) return "stale";
    this.readApplied.set(bot, seq);
    if (this.files.get(bot)?.stamp === stamp) return false;
    try {
      const { watches, broken } = parseBot(
        bot,
        text,
        { now: this.now, ...this.options.deps },
        `${this.options.botsDir}/${bot}`,
      );
      this.files.set(bot, { stamp, watches, broken });
      delete this.state.files[bot];
      this.log(`czujka: wczytano ${path} (czujek: ${watches.length})`);
      for (const w of watches) {
        this.log(
          `czujka: ${w.id} → ${w.source.description}; wątek ${w.thread}`,
        );
      }
      for (const b of broken) {
        this.log(
          `czujka: błąd w ${path}: ${b.error}; ta czujka wstrzymana, pozostałe działają`,
        );
      }
    } catch (error) {
      this.fileError(bot, path, error, stamp);
    }
    return true;
  }

  /**
   * Ponowny odczyt pliku bota tuż przed zatwierdzeniem wyniku albo doręczeniem.
   * Numer odczytu, gdy plik jest czytelny i poprawny (konfiguracja w pamięci
   * jest wtedy aktualna – po zmianie wczytana na nowo), inaczej `null`. Po
   * każdym dalszym oczekiwaniu ważność potwierdza {@link confirmed}.
   */
  private async fresh(bot: string): Promise<number | null> {
    const seq = ++this.readSeq;
    let result: boolean | null | "stale";
    try {
      result = await this.loadBot(bot, seq);
    } catch (error) {
      this.log(
        `czujka: nie można sprawdzić pliku bota ${bot}: ${message(error)}`,
      );
      return null;
    }
    if (result === true) await this.persist();
    // Odczyt wyprzedzony przez nowszy (także w trakcie zapisu stanu) niczego
    // nie potwierdza – nowszy mógł zastać brak pliku albo inną treść: wysyłka
    // czeka na następny odczyt.
    if (result === null || !this.confirmed(bot, seq)) return null;
    return this.files.get(bot)?.error ? null : seq;
  }

  /** Odczyt `seq` jest nadal ostatnim przyjętym wynikiem odczytu pliku bota. */
  private confirmed(bot: string, seq: number): boolean {
    return this.readApplied.get(bot) === seq;
  }

  /** Zapisuje błąd pliku bota; jego czujki stoją, a ich stan zostaje. */
  private fileError(
    bot: string,
    path: string,
    error: unknown,
    stamp?: string,
  ): boolean {
    const text = message(error);
    if (this.files.get(bot)?.error === text && !stamp) return false;
    this.files.set(bot, {
      stamp: stamp ?? `błąd`,
      watches: [],
      broken: [],
      error: text,
    });
    this.state.files[bot] = text;
    this.log(`czujka: błąd w ${path}: ${text}; czujki tego bota wstrzymane`);
    return true;
  }

  /**
   * Po utracie stanu: każda czujka bez punktu startowego – także wczytana później
   * (plik bota chwilowo błędny) – nadrabia od daty ze znacznika, z uwagą.
   */
  private recover(): boolean {
    const since = this.recovery;
    if (!since) return false;
    let changed = false;
    for (const watch of this.watches()) {
      const ws = this.state.watches[watch.id];
      if (ws && ws.cursor !== null) continue;
      this.state.watches[watch.id] = {
        ...(ws ?? { next: 0, failures: 0 }),
        cursor: { since },
      };
      changed = true;
    }
    return changed;
  }

  /**
   * Zdejmuje znacznik odzyskiwania dopiero, gdy katalog i wszystkie pliki botów
   * dały się wczytać, a każda czujka ma trwale zapisany kursor po nadrobieniu
   * całego zakresu (do granicy nadrabiania, nie tylko pierwszej porcji).
   * Czujka, która pojawi się potem, jest nowa i zaczyna normalnie.
   */
  private async finishRecovery(): Promise<void> {
    if (!this.recovery || !this.listed) return;
    const files = [...this.files.values()];
    if (
      files.some((f) => f.error || f.broken.length) ||
      Object.keys(this.state.files).length
    ) {
      return;
    }
    for (const watch of this.watches()) {
      const cursor = this.state.watches[watch.id]?.cursor;
      if (
        cursor === undefined || cursor === null || isRestore(cursor) ||
        catchingUp(cursor)
      ) return;
    }
    if (!(await this.persist())) return;
    try {
      await this.options.store.finishRecovery();
      this.recovery = undefined;
      this.log("czujka: odzyskiwanie po utracie stanu zakończone");
    } catch (error) {
      this.log(`czujka: nie zdjęto znacznika odzyskiwania: ${message(error)}`);
    }
  }

  /**
   * Termin kolejnego przebiegu po przebiegu w chwili `now`. Nigdy nie rzuca:
   * gdy harmonogramu nie da się obliczyć, kolejna próba za kwadrans.
   */
  private nextRun(watch: Watch, now: number): number {
    try {
      if (watch.source.calendar) return watch.source.calendar.next(now + 1).at;
      if (!watch.schedule) return now + watch.intervalMs;
      return nextSlot(watch.schedule, now);
    } catch (error) {
      this.log(
        `${watch.id}: nie wyznaczono terminu wg harmonogramu (${
          message(error)
        }); kolejna próba za ${QUIET_RECHECK_MS / 60_000} min`,
      );
      return now + QUIET_RECHECK_MS;
    }
  }

  /**
   * Plan przebiegów zgodny z konfiguracją. Nowa czujka z harmonogramem, której
   * źródło nie ustala punktu „od teraz”, czeka do pierwszego terminu. Po zmianie
   * planu (`co` ↔ `o`, godziny, strefa) termin to wcześniejszy z dotychczasowego
   * i nowego: zaległy przebieg się wykona, a nic nie przesunie się w przyszłość
   * ponad nowy plan. Stan sprzed harmonogramów (bez `plan`) przechodzi tak samo.
   */
  private plans(): boolean {
    const now = this.now();
    let changed = false;
    for (const watch of this.watches()) {
      try {
        if (this.plan(watch, now)) changed = true;
      } catch (error) {
        this.log(`${watch.id}: nie ustalono planu: ${message(error)}`);
      }
    }
    return changed;
  }

  private plan(watch: Watch, now: number): boolean {
    const ws = this.state.watches[watch.id];
    if (ws?.plan === watch.plan || this.running.has(watch.id)) return false;
    if (watch.source.calendar) {
      // Nowy kalendarz zaczyna od chwili wczytania, bez nadrabiania
      // terminów sprzed dodania lub zmiany planu. Także w ciszy.
      this.state.watches[watch.id] = {
        ...ws,
        cursor: now,
        next: this.nextRun(watch, now - 1),
        plan: watch.plan,
        failures: 0,
        error: undefined,
        seriesStart: undefined,
      };
      return true;
    }
    if (!ws) {
      if (!watch.schedule || watch.source.startsNow) return false;
      this.state.watches[watch.id] = {
        cursor: null,
        next: this.nextRun(watch, now),
        failures: 0,
        plan: watch.plan,
      };
      return true;
    }
    this.state.watches[watch.id] = {
      ...ws,
      next: Math.min(ws.next, this.nextRun(watch, now)),
      plan: watch.plan,
    };
    return true;
  }

  /**
   * Koniec ciszy czujki albo `null`, gdy wolno sprawdzać i budzić. Nigdy nie
   * rzuca; cisza bez przewidywalnego końca i błąd obliczeń trafiają do
   * dziennika raz na zmianę stanu.
   */
  quietUntil(watch: Watch, now = this.now()): QuietState | null {
    if (!watch.quiet) return null;
    const cached = this.quietCache.get(watch);
    if (cached && cached.from <= now && now < cached.state.until) {
      return cached.state;
    }
    this.quietCache.delete(watch);
    let state: QuietState | null;
    try {
      state = quietState(watch.quiet, now);
    } catch (error) {
      // W wątpliwości czujka działa jak bez ciszy: lepiej obudzić niż zgubić.
      this.noteQuiet(
        watch.id,
        `nie obliczono ciszy (${message(error)}); czujka działa jak bez ciszy`,
      );
      return null;
    }
    if (state?.unknown) {
      this.noteQuiet(
        watch.id,
        `cisza (${state.reason}) bez przewidywalnego końca; czujka sprawdza ją ponownie co ${
          QUIET_RECHECK_MS / 60_000
        } min (najbliżej ${formatLocal(state.until, watch.quiet.zone)})`,
        "unknown",
      );
    } else this.quietNotes.delete(watch.id);
    if (state) this.quietCache.set(watch, { from: now, state });
    return state;
  }

  /**
   * Trwające okno ciszy czujki albo `null`. W oknie czujka sprawdza źródło i
   * zbiera zdarzenia, ale nie budzi. Błąd obliczeń (nie powinien się zdarzyć)
   * daje ciszę: lepiej spóźnić wybudzenie niż zbudzić w oknie ciszy.
   */
  pausedUntil(watch: Watch, now = this.now()): Interval | null {
    if (!watch.pauses?.length) return null;
    try {
      return pausedAt(watch.pauses, now);
    } catch (error) {
      this.noteQuiet(
        watch.id,
        `nie obliczono okna ciszy (${message(error)}); wybudzenia czekają`,
        "pause",
      );
      return { start: now, end: now + QUIET_RECHECK_MS };
    }
  }

  /** Wpis w dzienniku o kłopocie z ciszą, raz na rodzaj kłopotu. */
  private noteQuiet(id: string, text: string, kind = "error"): void {
    if (this.quietNotes.get(id) === kind) return;
    this.quietNotes.set(id, kind);
    this.log(`${id}: ${text}`);
  }

  /** Usuwa stan i wybudzenia czujek, których na pewno już nie ma. */
  private prune(): boolean {
    const gone = (id: string) => {
      const bot = id.slice(0, id.lastIndexOf("/"));
      const file = this.files.get(bot);
      return !this.current(id) && !file?.error &&
        !file?.broken.some((b) => b.id === id) && !this.running.has(id);
    };
    let changed = false;
    for (const id of Object.keys(this.state.watches)) {
      if (!gone(id)) continue;
      delete this.state.watches[id];
      changed = true;
    }
    const kept = this.state.deliveries.filter((d) => {
      if (!gone(d.watch)) return true;
      this.log(
        `${d.watch}: czujki już nie ma, usunięto niedoręczone wybudzenie ${d.id}`,
      );
      this.durable.delete(versionKey(d));
      return false;
    });
    if (kept.length !== this.state.deliveries.length) {
      this.state.deliveries = kept;
      changed = true;
    }
    return changed;
  }

  /** Uruchamia należne przebiegi; błąd jednej czujki nie zatrzymuje pozostałych. */
  startDue(): void {
    const now = this.now();
    for (const watch of this.watches()) {
      try {
        this.startWatch(watch, now);
      } catch (error) {
        this.log(`${watch.id}: pominięto w tym cyklu: ${message(error)}`);
      }
    }
    this.kick();
  }

  private startWatch(watch: Watch, now: number): void {
    if (this.running.has(watch.id)) return;
    const ws = this.state.watches[watch.id];
    if (ws && ws.next > now) return;
    // W ciszy nie sprawdza; zaległy przebieg wykona się raz, po ciszy. Wyjątek:
    // ustalenie punktu (bez wybudzenia) – „od teraz” poczty, Zulipa i Forgejo, by
    // wiadomości z czasu ciszy nie przepadły przed punktem ustalonym dopiero
    // po niej, a dla pliku sprawdzenie dostępu (stan zgłosi przebieg po
    // ciszy). Dopóki punktu nie ma (np. pierwsza próba się nie udała), próby
    // idą w zwykłym rytmie ponowień także w ciszy.
    const unset = !ws || ws.cursor === null;
    const quiet = this.quietUntil(watch, now) !== null;
    const establish = unset &&
      (watch.source.startsNow === true || !!watch.source.establish);
    if (quiet && !establish) return;
    const task =
      (quiet && !watch.source.startsNow
        ? this.establishWatch(watch)
        : this.runWatch(watch))
        .catch((error) => this.unexpected(watch, error))
        .finally(() => this.running.delete(watch.id));
    this.running.set(watch.id, task);
  }

  /**
   * Nieprzewidziany błąd przebiegu (poza źródłem i filtrami): wpis w dzienniku
   * i ponowna próba po przerwie, kursor bez zmian.
   */
  private unexpected(watch: Watch, error: unknown): void {
    const ws = this.state.watches[watch.id] ??
      { cursor: null, next: 0, failures: 0 };
    const failures = ws.failures + 1;
    this.state.watches[watch.id] = {
      ...ws,
      failures,
      error: `błąd czujki: ${message(error)}`,
      next: this.now() + backoff(failures),
    };
    this.log(
      `${watch.id}: nieoczekiwany błąd przebiegu (${failures}. z rzędu): ${
        message(error)
      }`,
    );
  }

  /** Doręcza należne wybudzenia, jeśli doręczanie już nie trwa. */
  private kick(): void {
    const now = this.now();
    if (
      !this.delivering &&
      this.state.deliveries.some((d) =>
        d.next <= now && this.durable.has(versionKey(d))
      )
    ) {
      this.delivering = this.deliver().finally(
        () => (this.delivering = undefined),
      );
    }
  }

  /**
   * Zapis stanu; wersje wpisów kolejki z zapisanej treści stają się gotowe do
   * wysyłki (wersja zastępująca wpis o tym samym ID – dopiero po jej zapisie).
   */
  private async persist(): Promise<boolean> {
    const keys = this.state.deliveries.map(versionKey);
    try {
      await this.options.store.save(this.state);
      for (const key of keys) this.durable.add(key);
      return true;
    } catch (error) {
      this.log(`czujka: nie zapisano stanu: ${message(error)}`);
      return false;
    }
  }

  /**
   * Wynik przebiegu liczy się tylko, jeśli plik bota da się teraz odczytać, a
   * konfiguracja czujki się nie zmieniła; inaczej kursor zostaje i przebieg
   * powtórzy się wg aktualnej konfiguracji.
   */
  private async stale(watch: Watch): Promise<boolean> {
    const fresh = await this.fresh(botOf(watch.id));
    if (
      fresh !== null && this.current(watch.id)?.signature === watch.signature
    ) {
      return false;
    }
    this.log(
      `${watch.id}: konfiguracja zmieniła się w trakcie przebiegu; wynik odrzucony`,
    );
    return true;
  }

  /**
   * Odrzucony wynik nie może przesunąć punktu startowego ani początku
   * nadrabiania: zapisuje punkt ustalony w tym przebiegu (`PollResult.base`),
   * o ile kursor czujki nie zmienił się w międzyczasie.
   */
  private async keepBase(
    id: string,
    ws: WatchState,
    base: unknown,
  ): Promise<void> {
    const now = this.state.watches[id];
    if (base === undefined || (now?.cursor ?? null) !== ws.cursor) return;
    this.state.watches[id] = { ...(now ?? ws), cursor: base };
    this.log(`${id}: zachowano punkt ustalony w odrzuconym przebiegu`);
    await this.persist();
  }

  /**
   * Ustalenie punktu źródła bez „od teraz” (plik) w ciszy: kursor, który
   * niczego nie uznaje za zgłoszone; termin zostaje należny, więc pełny
   * przebieg wykona się zaraz po ciszy.
   */
  private async establishWatch(watch: Watch): Promise<void> {
    const ws: WatchState = this.state.watches[watch.id] ??
      { cursor: null, next: 0, failures: 0 };
    let cursor: unknown;
    try {
      cursor = await watch.source.establish!();
    } catch (error) {
      if (await this.stale(watch)) return;
      const failures = ws.failures + 1;
      const text = message(error);
      this.state.watches[watch.id] = this.withPending(watch.id, {
        ...ws,
        failures,
        error: text,
        next: this.now() + backoff(failures),
      });
      this.log(
        `${watch.id}: błąd ustalania punktu w ciszy (${failures}. z rzędu): ${text}`,
      );
      await this.persist();
      return;
    }
    if (await this.stale(watch)) return;
    const { error: _, ...rest } = ws;
    this.state.watches[watch.id] = this.withPending(watch.id, {
      ...rest,
      cursor,
      failures: 0,
      next: Math.min(ws.next, this.now()),
      plan: watch.plan,
    });
    this.log(
      `${watch.id}: punkt ustalony w ciszy; stan zgłosi przebieg po ciszy`,
    );
    await this.persist();
  }

  private async runWatch(watch: Watch): Promise<void> {
    const ws: WatchState = this.state.watches[watch.id] ??
      { cursor: null, next: 0, failures: 0 };
    // Termin wg harmonogramu liczony od chwili odczytu źródła – przy serii
    // porcji od początku pierwszej z nich: termin, który minął w trakcie
    // długiego przebiegu albo serii, wykona się raz, zaraz po niej.
    const started = ws.seriesStart ?? this.now();
    let result: PollResult;
    const matches: Match[] = [];
    try {
      // Zaległe wycofania (zapisane trwale) nakładane przed odczytem.
      result = await pollRounds(
        watch,
        this.applyWithdrawals(watch, ws.cursor, ws.withdrawals),
      );
      for (const item of result.items) {
        const chain = await runChain(watch.filters, item);
        const labels = chain.verdicts.map((v) => v.label).join("; ") ||
          "bez filtrów";
        this.log(
          `${watch.id} ${item.ref}: ${
            chain.pass ? "PASUJE" : "pominięty"
          } | ${labels}`,
        );
        if (chain.pass) matches.push({ item, verdicts: chain.verdicts });
      }
    } catch (error) {
      if (await this.stale(watch)) return;
      const failures = ws.failures + 1;
      const text = message(error);
      this.state.watches[watch.id] = this.withPending(watch.id, {
        ...ws,
        failures,
        error: text,
        next: this.now() + backoff(failures),
      });
      this.log(`${watch.id}: błąd źródła (${failures}. z rzędu): ${text}`);
      await this.persist();
      return;
    }
    if (await this.stale(watch)) {
      await this.keepBase(watch.id, ws, result.base);
      return;
    }
    for (const note of result.notes) this.log(`${watch.id}: ${note}`);
    // Uwagi informacyjne tylko przy wybudzeniu z trafieniem; same nie budzą.
    const notes = matches.length
      ? [...result.notes, ...(result.info ?? [])]
      : result.notes;
    const at = new Date(this.now()).toISOString();
    const failures = result.error ? ws.failures + 1 : 0;
    const next: WatchState = {
      cursor: result.cursor,
      lastRun: at,
      lastWake: ws.lastWake,
      next: result.error
        ? this.now() + backoff(failures)
        : result.more
        ? this.now() + this.tickMs
        : this.nextRun(
          watch,
          watch.schedule || watch.source.calendar ? started : this.now(),
        ),
      failures,
      plan: watch.plan,
      // Seria trwa (kolejna porcja albo ponowienie po błędzie w jej trakcie).
      ...(watch.schedule && (result.more || result.error)
        ? { seriesStart: started }
        : {}),
    };
    if (result.error) {
      next.error = `przerwano w połowie porcji: ${message(result.error)}`;
      this.log(`${watch.id}: ${next.error} (${failures}. z rzędu)`);
    }
    // Źródło z osobnymi elementami (np. sygnały limitów): każdy element to
    // osobne wybudzenie z własnym terminem ważności i danymi do ponownej oceny.
    const separate = watch.source.separate === true && matches.length > 0;
    const groups = separate
      ? matches.map((m) => [m])
      : matches.length || notes.length
      ? [matches]
      : [];
    // Najpierw wszystkie wpisy (ID, treść, wersja), dopiero potem – bez
    // `await` pomiędzy – wstawienie całej partii i podmiana kursora: zapis
    // zlecony w międzyczasie przez inną operację (np. koniec dostawy) nie
    // utrwali części partii ze starym kursorem.
    const ids: string[] = [];
    for (const group of groups) {
      const part = separate
        ? { ...result, items: group.map((m) => m.item), notes }
        : { ...result, notes };
      ids.push(await deliveryId(watch.id, part));
    }
    groups.forEach((group, n) => {
      const expires = separate ? group[0].item.expires : result.expires;
      const check = separate ? group[0].item.check : undefined;
      // Sygnał zależny od stanu o treści już doręczonej: ID z numerem
      // kolejnym (czekający wpis o tym ID nadal zostaje zastąpiony).
      const base = ids[n];
      const count = check !== undefined
        ? this.deliveredCount(watch.id, base)
        : 0;
      const id = count ? `${base}-${count}` : base;
      const version = (separate ? group[0].item.version : undefined) ??
        this.nextVersion();
      const text = redact(formatMessage({
        watchId: watch.id,
        deliveryId: id,
        instruction: watch.instruction,
        origin: result.origin,
        matches: group,
        notes,
        more: result.more,
        heading: result.heading,
      }));
      const entry: Delivery = {
        id,
        watch: watch.id,
        text,
        created: this.now(),
        attempts: 0,
        next: this.now(),
        ...(expires !== undefined ? { expires } : {}),
        ...(check !== undefined ? { check } : {}),
        version,
        ...(id !== base ? { base } : {}),
      };
      const index = this.state.deliveries.findIndex((d) => d.id === id);
      if (index < 0) this.state.deliveries.push(entry);
      else if (expires !== undefined || check !== undefined) {
        // Sygnał zależny od stanu (z terminem ważności) zgłoszony ponownie,
        // gdy poprzedni o tym samym ID jeszcze czeka: nowa wersja wpisu (nowa
        // treść i termin ważności) zastępuje starą na jej miejscu w kolejce.
        // Operacje w toku dla starej wersji jej nie dotkną, a wysłać ją wolno
        // dopiero po trwałym zapisie. Próba od razu.
        const old = this.state.deliveries[index];
        this.state.deliveries[index] = {
          ...entry,
          created: old.created,
          attempts: old.attempts,
          ...(old.error !== undefined ? { error: old.error } : {}),
          ...(old.awaitsAnswer !== undefined
            ? { awaitsAnswer: old.awaitsAnswer }
            : {}),
        };
        this.log(`${watch.id}: wybudzenie ${id} zastąpione nową wersją`);
      }
      next.lastWake = at;
      this.log(
        `${watch.id}: wybudzenie ${id} w kolejce (elementów: ${group.length})`,
      );
    });
    // Wycofania zaległe i te z czasu przebiegu (np. wygaśnięcie starej wersji)
    // nakładane na nowy kursor; źródło dotyka tylko zgłoszenia o tej samej
    // wersji, więc nowsze zgłoszenie z tego przebiegu zostaje.
    next.cursor = this.applyWithdrawals(
      watch,
      next.cursor,
      this.state.watches[watch.id]?.withdrawals,
    );
    // Kursor i kolejka w jednym zapisie; wysyłka dopiero po nim.
    const delivered = this.state.watches[watch.id]?.delivered;
    if (delivered?.length) next.delivered = delivered;
    this.state.watches[watch.id] = next;
    await this.persist();
    this.kick();
  }

  /** Ponawia bez końca, z przerwą do 30 min; porzucić może tylko operator (`czujka porzuc`). */
  private expired(delivery: Delivery): boolean {
    return delivery.expires !== undefined && this.now() >= delivery.expires;
  }

  /**
   * Usuwa tę wersję wpisu z kolejki bez wysyłki. Sygnał zależny od stanu,
   * który nie dotarł, trafia do zaległych wycofań czujki (w tym samym zapisie):
   * źródło nałoży je na kursor przy najbliższym przebiegu – także gdy teraz
   * konfiguracja czujki jest zła – i dotknie tylko zgłoszenia tej wersji.
   */
  private async abandon(delivery: Delivery, why: string): Promise<void> {
    if (!this.live(delivery)) return;
    this.state.deliveries = this.state.deliveries.filter((d) => d !== delivery);
    this.durable.delete(versionKey(delivery));
    const ws = this.state.watches[delivery.watch];
    if (delivery.check !== undefined && ws) {
      const entry: Withdrawal = {
        check: delivery.check,
        ...(delivery.version !== undefined
          ? { version: delivery.version }
          : {}),
      };
      this.state.watches[delivery.watch] = {
        ...ws,
        withdrawals: [...(ws.withdrawals ?? []), entry].slice(
          -MAX_WITHDRAWALS,
        ),
      };
    }
    this.log(`${delivery.watch}: wybudzenie ${delivery.id} ${why}`);
    await this.persist();
  }

  /**
   * Wpis zebrany w oknie ciszy (kandydat do porcji po oknie): bez terminu
   * ważności i ponownej oceny, utworzony w oknie. Błąd obliczeń okien: nie.
   */
  private collected(watch: Watch | undefined, d: Delivery): boolean {
    if (!watch?.pauses?.length) return false;
    if (d.check !== undefined || d.expires !== undefined) return false;
    try {
      return pausedAt(watch.pauses, d.created) !== null;
    } catch {
      return false;
    }
  }

  /**
   * Wybudzenia zebrane w oknie ciszy wychodzą po nim razem, jednym
   * wybudzeniem (do {@link BATCH_CHARS} znaków razem z nagłówkiem i
   * separatorami), a nie serią: należne, trwale zapisane wersje, bez terminu
   * ważności i ponownej oceny, utworzone w oknie ciszy.
   */
  private pauseBatch(watch: Watch, first: Delivery): Delivery[] {
    const plain = (d: Delivery) =>
      d.watch === first.watch && d.next <= this.now() &&
      this.durable.has(versionKey(d)) && this.collected(watch, d);
    if (!plain(first)) return [first];
    const batch: Delivery[] = [];
    for (const d of this.state.deliveries) {
      if (!plain(d)) continue;
      if (
        batch.length &&
        batchText(watch.id, [...batch, d]).length > BATCH_CHARS
      ) break;
      batch.push(d);
    }
    return batch.length ? batch : [first];
  }

  /**
   * Wysyła należne, trwale zapisane wersje wpisów. Po każdym oczekiwaniu
   * (odczyt pliku, ponowna ocena) sprawdza, czy ta wersja wciąż jest w
   * kolejce: wynik pracy nad wersją zastąpioną albo usuniętą jest odrzucany.
   * Wpis wysłany już razem z innymi z okna ciszy nie jest w kolejce.
   */
  private async deliver(): Promise<void> {
    // Czujki, których wpis został w kolejce na później (ponowienie, niezapisana
    // wersja, cisza, odrzucona ocena, błąd wysyłki): ich późniejsze wpisy
    // czekają za nim do następnego przebiegu, żeby odbiorca nie dostał
    // nowszych zdarzeń przed starszymi. Jedyny wyjątek: sygnał zależny od
    // stanu (osobny dla każdego okna, z terminem ważności), który czeka na
    // przyszły termin ponowienia – sygnały innych okien nie czekają za nim, bo
    // wygasłyby w kolejce. Sygnał z należną próbą, którego wersja czeka tylko
    // na trwały zapis, wstrzymuje resztę jak każdy inny wpis. Tak samo sygnał,
    // który czeka na odpowiedź użytkownika w wątku (`awaitsAnswer`).
    // O wyjątku decyduje wersja, która po próbie czeka w kolejce (mogła
    // zastąpić tę z początku przebiegu); próba nieudana w tym przebiegu
    // wstrzymuje resztę do następnego.
    const held = new Set<string>();
    for (const delivery of [...this.state.deliveries]) {
      if (held.has(delivery.watch)) continue;
      const tried = delivery.next <= this.now();
      try {
        await this.deliverOne(delivery);
      } catch (error) {
        if (error === STOP) break;
        throw error;
      } finally {
        const queued = this.waiting(delivery);
        const retryLater = queued !== undefined &&
          queued.awaitsAnswer === undefined &&
          queued.check !== undefined && queued.next > this.now() &&
          !(queued === delivery && tried);
        if (queued && !retryLater) held.add(delivery.watch);
      }
    }
  }

  /** Wersja tego wpisu, która nadal czeka w kolejce. */
  private waiting(delivery: Delivery): Delivery | undefined {
    return this.state.deliveries.find((d) =>
      d.watch === delivery.watch && d.id === delivery.id
    );
  }

  /** Jedna próba doręczenia wpisu ({@link deliver}); `STOP` kończy przebieg. */
  private async deliverOne(delivery: Delivery): Promise<void> {
    if (!this.live(delivery)) return;
    if (
      delivery.next > this.now() || !this.durable.has(versionKey(delivery))
    ) {
      return;
    }
    // Cel z aktualnej konfiguracji, odczytanej z pliku tuż przed wysyłką; gdy
    // katalogu albo pliku bota nie da się odczytać, wybudzenie czeka (nie
    // wysyłamy na cel z pamięci).
    if (!this.listed) throw STOP;
    if (this.expired(delivery)) {
      await this.abandon(delivery, "wygasło przed doręczeniem (porzucone)");
      return;
    }
    let batch = [delivery];
    try {
      // W ciszy czujka nie budzi: wybudzenie czeka do jej końca.
      // Tak samo w oknie ciszy (zdarzenia są już zebrane, wyjdą po oknie).
      const before = this.current(delivery.watch);
      if (before && (this.quietUntil(before) || this.pausedUntil(before))) {
        return;
      }
      const bot = botOf(delivery.watch);
      let read = await this.fresh(bot);
      if (read === null) return;
      if (!this.live(delivery)) return;
      const watch = this.current(delivery.watch);
      if (!watch || this.quietUntil(watch) || this.pausedUntil(watch)) {
        return;
      }
      // Sygnał zależny od stanu (np. nadwyżka limitów) sprawdzany ponownie
      // tuż przed każdą próbą: nieaktualny jest wycofywany, nie wysyłany.
      if (delivery.check !== undefined) {
        const reason = watch.source.revalidate
          ? await watch.source.revalidate(delivery.check)
          : "źródło czujki nie potwierdza już tego sygnału";
        // Ocena dotyczyła tej wersji; nowsza oceni się sama.
        if (!this.live(delivery)) return;
        // Ocena wiąże się z konfiguracją, według której ją wykonano: plik
        // czytany ponownie; po zmianie czujki (np. okno ciszy, historia,
        // wątek) wynik przepada, a wpis oceni się według nowej.
        read = await this.fresh(bot);
        if (read === null) return;
        if (this.current(delivery.watch)?.signature !== watch.signature) {
          this.log(
            `${delivery.watch}: konfiguracja zmieniła się w trakcie ponownej oceny ${delivery.id}; ocena powtórzy się według nowej`,
          );
          return;
        }
        if (!this.live(delivery)) return;
        if (reason !== null) {
          await this.abandon(
            delivery,
            `wycofane przed doręczeniem: ${reason}`,
          );
          return;
        }
      }
      // Ponowna ocena i sprawdzanie wątku trwają: termin ważności jeszcze
      // raz, tuż przed samą wysyłką.
      if (this.expired(delivery)) {
        await this.abandon(delivery, "wygasło przed doręczeniem (porzucone)");
        return;
      }
      // Dalej tylko według aktualnej konfiguracji (po ponownej ocenie –
      // tej samej, według której oceniono).
      const target = this.current(delivery.watch);
      if (!target) return;
      batch = this.pauseBatch(target, delivery);
      let text = redact(batchText(target.id, batch));
      // Gotowa wiadomość (po ukryciu sekretów) też mieści się w limicie.
      while (batch.length > 1 && text.length > BATCH_CHARS) {
        batch = batch.slice(0, -1);
        text = redact(batchText(target.id, batch));
      }
      // Cisza i okno ciszy sprawdzane po przygotowaniu treści, tuż przed
      // wysyłką: granica mogła minąć w trakcie oceny albo składania porcji.
      if (this.quietUntil(target) || this.pausedUntil(target)) {
        batch = [delivery];
        return;
      }
      // Konfiguracja, według której wysyłamy, nadal jest ostatnim przyjętym
      // odczytem pliku (po każdym oczekiwaniu od odczytu nowszy mógł zastać
      // brak pliku albo inną treść).
      if (!this.confirmed(bot, read)) {
        batch = [delivery];
        return;
      }
      await this.options.wake(target.thread, text, target.environment);
      // Odbiorca rozpoznaje wybudzenie po ID: wersja, która w trakcie
      // wysyłki zastąpiła wysłaną o tym samym ID, też jest już doręczona –
      // ale tylko u tego samego adresata (wątek i środowisko z bieżącej
      // konfiguracji); dla nowego adresata czeka na własną wysyłkę.
      const latest = this.current(delivery.watch);
      const same = latest !== undefined && latest.thread === target.thread &&
        (latest.environment ?? null) === (target.environment ?? null);
      const ids = new Set(batch.map((d) => d.id));
      const sent = this.state.deliveries.filter((d) =>
        batch.includes(d) || (same && ids.has(d.id))
      );
      this.state.deliveries = this.state.deliveries.filter((d) =>
        !sent.includes(d)
      );
      for (const d of [...batch, ...sent]) this.durable.delete(versionKey(d));
      for (const d of batch) {
        if (d.check !== undefined) {
          this.markDelivered(d.watch, d.base ?? d.id);
        }
      }
      this.log(
        `${delivery.watch}: doręczono wybudzenie ${[...ids].join(", ")}`,
      );
      for (const d of sent) {
        if (batch.includes(d)) continue;
        this.log(
          `${d.watch}: nowsza wersja wybudzenia ${d.id} zastąpiła je w trakcie wysyłki; uznana za doręczoną`,
        );
      }
      for (const d of this.state.deliveries) {
        if (!ids.has(d.id)) continue;
        this.log(
          `${d.watch}: nowsza wersja wybudzenia ${d.id} czeka na wysyłkę do zmienionego adresata`,
        );
      }
    } catch (error) {
      for (const d of batch) {
        // Pytanie do użytkownika to nie awaria: bez licznika prób i bez
        // rosnącej przerwy; w dzienniku tylko początek czekania.
        if (error instanceof AwaitsAnswerError) {
          if (d.awaitsAnswer === undefined) {
            d.awaitsAnswer = this.now();
            this.log(`${d.watch}: ${d.id} czeka w kolejce: ${error.message}`);
          }
          delete d.error;
          d.next = this.now() + AWAITS_ANSWER_MS;
          continue;
        }
        delete d.awaitsAnswer;
        d.attempts++;
        d.error = message(error);
        d.next = this.now() + backoff(d.attempts, 30_000);
        this.log(
          `${d.watch}: nie doręczono ${d.id} (${d.attempts}. próba): ${d.error}`,
        );
      }
    }
    await this.persist();
  }
}
