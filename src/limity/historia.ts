/**
 * Trwała historia próbek limitów, osobno dla każdego okna każdej puli.
 * Odcinek = próbki między dwoma resetami (ten sam termin resetu). Nowy reset
 * albo spadek zużycia bez resetu zamyka odcinek do podsumowania – historia
 * zamkniętych odcinków nie jest nadpisywana, tylko ograniczona liczbą.
 * Próbki nie budzą bota; służą wyłącznie prognozie.
 */

/** [czas pomiaru ms, zużycie pp] */
export type Sample = [number, number];

export interface Segment {
  /** Termin resetu tego odcinka (ms od epoki). */
  reset: number;
  samples: Sample[];
}

export interface ClosedSegment {
  reset: number;
  start: number;
  end: number;
  from: number;
  to: number;
  /** Dlaczego zamknięty: nowy reset albo spadek zużycia bez resetu. */
  why: "reset" | "spadek";
}

export interface WindowHistory {
  /**
   * Tożsamość okna z konfiguracji (konto, pomiary, źródła). Inna niż bieżąca =
   * historia innego źródła: zimny start.
   */
  identity?: string;
  current?: Segment;
  closed: ClosedSegment[];
  /**
   * Znacznik konta każdego pomiaru okna (`null` – źródło nie podało konta).
   * Inny znacznik wiarygodnego odczytu = inne konto: zimny start.
   */
  accounts?: Record<string, string | null>;
  /** Licznik zimnych startów po zmianie konta (do kursora i ponownej oceny). */
  epoch?: number;
  /**
   * Ostatni przyjęty odczyt każdego pomiaru (`<kolektor>:<dostawca>/<okno>`):
   * z nim porównuje się kolejne odczyty tego samego kolektora, zanim zostaną
   * połączone z innymi. Brak pola – stan sprzed tej zmiany.
   */
  seen?: Record<string, SeenReading>;
}

/** Ostatni przyjęty odczyt jednego pomiaru. */
export interface SeenReading {
  at: number;
  used: number;
  reset: number | null;
  /** Znacznik konta (`null` – źródło go nie podało). */
  account: string | null;
}

export interface CollectorHealth {
  lastTry: number;
  lastOk?: number;
  error?: string;
  discovered: string[];
  /** Ile odczytów okien dał ostatni udany przebieg. */
  readings: number;
  /** Czas najnowszego wiarygodnego (nie nieaktualnego) pomiaru z tego kolektora. */
  newest?: number;
  /**
   * Ile z odczytów ostatniego przebiegu było wiarygodnych (świeżych). Brak
   * pola – stan sprzed tej zmiany.
   */
  reliable?: number;
}

export interface History {
  version: 1;
  windows: Record<string, WindowHistory>;
  collectors: Record<string, CollectorHealth>;
  /** Ostatnia ocena każdej puli (do statusu). */
  assessments: Record<string, string[]>;
  /** Kiedy zapisano ostatnią ocenę. */
  assessedAt?: number;
}

export const MAX_SAMPLES = 5_000;
export const MAX_CLOSED = 12;
/** Próbki rzadziej niż co tyle, chyba że zużycie się zmieniło. */
export const SAMPLE_SPACING_MS = 4 * 60_000;
/** Różnica terminów resetu traktowana jako ten sam reset. */
export const RESET_TOLERANCE_MS = 10 * 60_000;
/** Spadek zużycia mniejszy niż tyle pp to zaokrąglenie, nie nowy odcinek. */
const DROP_PP = 0.5;

export function emptyHistory(): History {
  return { version: 1, windows: {}, collectors: {}, assessments: {} };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v);

function validSamples(v: unknown): v is Sample[] {
  return Array.isArray(v) &&
    v.every((s) =>
      Array.isArray(s) && s.length === 2 && finite(s[0]) && finite(s[1])
    );
}

function validSeen(v: unknown): boolean {
  return isObject(v) && finite(v.at) && finite(v.used) &&
    (v.reset === null || finite(v.reset)) &&
    (v.account === null || typeof v.account === "string");
}

function validClosed(v: unknown): boolean {
  return isObject(v) && finite(v.reset) && finite(v.start) &&
    finite(v.end) && finite(v.from) && finite(v.to) &&
    (v.why === "reset" || v.why === "spadek");
}

/** Pełne sprawdzenie kształtu; rzuca przy niezgodności. */
export function validateHistory(value: unknown): History {
  if (!isObject(value) || value.version !== 1) {
    throw new Error("nieznana wersja historii limitów");
  }
  if (!isObject(value.windows) || !isObject(value.collectors)) {
    throw new Error("uszkodzona historia limitów");
  }
  for (const w of Object.values(value.windows)) {
    if (
      !isObject(w) || !Array.isArray(w.closed) ||
      !w.closed.every(validClosed) ||
      (w.identity !== undefined && typeof w.identity !== "string") ||
      (w.epoch !== undefined && !finite(w.epoch)) ||
      (w.seen !== undefined && (!isObject(w.seen) ||
        !Object.values(w.seen).every(validSeen))) ||
      (w.accounts !== undefined && (!isObject(w.accounts) ||
        !Object.values(w.accounts).every((x) =>
          x === null || typeof x === "string"
        )))
    ) {
      throw new Error("uszkodzona historia okna");
    }
    if (
      w.current !== undefined &&
      (!isObject(w.current) || !finite(w.current.reset) ||
        !validSamples(w.current.samples))
    ) throw new Error("uszkodzony odcinek okna");
  }
  for (const c of Object.values(value.collectors)) {
    if (
      !isObject(c) || !finite(c.lastTry) || !Array.isArray(c.discovered) ||
      !finite(c.readings) || (c.newest !== undefined && !finite(c.newest)) ||
      (c.reliable !== undefined && !finite(c.reliable))
    ) throw new Error("uszkodzony stan kolektora");
  }
  if (!isObject(value.assessments)) value.assessments = {};
  return value as unknown as History;
}

function close(w: WindowHistory, why: ClosedSegment["why"]): void {
  const seg = w.current;
  if (!seg || !seg.samples.length) return;
  const first = seg.samples[0];
  const last = seg.samples[seg.samples.length - 1];
  w.closed.push({
    reset: seg.reset,
    start: first[0],
    end: last[0],
    from: first[1],
    to: last[1],
    why,
  });
  if (w.closed.length > MAX_CLOSED) {
    w.closed.splice(0, w.closed.length - MAX_CLOSED);
  }
  w.current = undefined;
}

/**
 * Dopisuje próbkę (tylko świeży, zgodny pomiar z terminem resetu). Zwraca, czy
 * historia się zmieniła.
 */
export function addSample(
  w: WindowHistory,
  at: number,
  used: number,
  reset: number,
): boolean {
  let seg = w.current;
  // Ten sam albo starszy pomiar niczego nie zmienia – także gdy ma inny termin
  // resetu (spóźniony odczyt nie zamyka bieżącego odcinka).
  if (
    seg && seg.samples.length && at <= seg.samples[seg.samples.length - 1][0]
  ) {
    return false;
  }
  if (seg && Math.abs(seg.reset - reset) > RESET_TOLERANCE_MS) {
    close(w, "reset");
    seg = undefined;
  }
  if (seg && seg.samples.length) {
    const last = seg.samples[seg.samples.length - 1];
    if (used < last[1] - DROP_PP) {
      // Spadek bez zmiany resetu: ciągłość przerwana, liczymy od nowa.
      close(w, "spadek");
      seg = undefined;
    } else if (at - last[0] < SAMPLE_SPACING_MS && used === last[1]) {
      return false;
    }
  }
  if (!seg) {
    seg = { reset, samples: [] };
    w.current = seg;
  }
  seg.samples.push([at, used]);
  if (seg.samples.length > MAX_SAMPLES) {
    seg.samples.splice(0, seg.samples.length - MAX_SAMPLES);
  }
  return true;
}

/** Część plików, do której da się pisać (w testach – atrapa krótkich zapisów). */
export interface Writer {
  write(data: Uint8Array): Promise<number>;
}

/**
 * Zapisuje wszystkie bajty: pojedyncze `write()` może zapisać tylko część.
 * Zapis bez postępu to błąd (nie pętla bez końca).
 */
export async function writeAll(file: Writer, data: Uint8Array): Promise<void> {
  let at = 0;
  while (at < data.length) {
    const n = await file.write(data.subarray(at));
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error("zapis historii limitów nie robi postępu");
    }
    at += n;
  }
}

export class HistoryFile {
  constructor(readonly path: string) {}

  async load(): Promise<History> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return emptyHistory();
      throw error;
    }
    try {
      return validateHistory(JSON.parse(text));
    } catch (error) {
      // Uszkodzonej historii nie nadpisujemy po cichu: odkładamy ją obok i
      // zaczynamy od zimnego startu (który nie daje sygnałów).
      await Deno.rename(this.path, `${this.path}.uszkodzona-${Date.now()}`)
        .catch(() => {});
      console.log(
        `limity: historia nieczytelna (${
          error instanceof Error ? error.message : error
        }); zimny start`,
      );
      return emptyHistory();
    }
  }

  async save(history: History): Promise<void> {
    validateHistory(history);
    const dir = this.path.slice(0, this.path.lastIndexOf("/"));
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    const file = await Deno.open(tmp, {
      write: true,
      create: true,
      truncate: true,
      mode: 0o600,
    });
    try {
      await writeAll(file, new TextEncoder().encode(JSON.stringify(history)));
      await file.sync();
    } finally {
      file.close();
    }
    // Podmiana dopiero po zapisaniu i zsynchronizowaniu wszystkich bajtów.
    await Deno.rename(tmp, this.path);
  }
}
