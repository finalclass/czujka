/**
 * Źródło „plik”: linie pliku w katalogu bota pasujące do wzorca (domyślnie
 * niezaznaczone pola listy zadań `- [ ]`). Budzi, gdy pasujących linii jest co
 * najmniej jedna, a ich zbiór różni się od zgłoszonego ostatnio (odcisk), więc o
 * ten sam zbiór nie budzi drugi raz. Tylko odczyt; nie wychodzi poza katalog
 * bota ani przez `..`, ani przez dowiązania.
 */
import { digest } from "../hash.ts";
import {
  ConfigError,
  type Item,
  type PollResult,
  type Source,
} from "../types.ts";
import { onlyKeys } from "../validate.ts";

export const DEFAULT_PATTERN = String.raw`^\s*[-*] \[ \]`;
/**
 * Twardy limit odczytu pliku (bajty), rozsądny dla listy zadań. Plik jest
 * czytany strumieniowo w całości do tej granicy; dalszej części czujka nie
 * widzi i mówi o tym uwagą, która budzi bota (raz, dopóki limit jest
 * przekroczony).
 */
export const FILE_BYTES = 8 * 1024 * 1024;
/** Twardy limit pasujących linii; nadmiar liczony i zgłaszany uwagą. */
export const FILE_MATCHES = 5_000;
/** Mniej więcej tyle pasujących linii mieści jeden przebieg demona (porcje). */
export const FILE_LINES = 500;
/** Skróty ostatnio zgłoszonych linii (do oznaczania nowych) – najwyżej tyle. */
const KNOWN_LINES = 2_000;
/**
 * Migawka pliku zmienionego krócej niż tyle przed odczytem nie jest ponownie
 * używana: kolejna zmiana w tej samej chwili (ta sama milisekunda w czasie
 * modyfikacji, ten sam rozmiar) byłaby niewidoczna w znaczniku.
 */
const RACY_MS = 1_000;
/** Wzorzec sprawdzany na początku linii tej długości. */
const LINE_CHARS = 2_000;

export interface FileConfig {
  /** Ścieżka względem katalogu bota. */
  sciezka: string;
  wzorzec: string;
}

export interface FileLimits {
  bytes: number;
  matches: number;
  /** Próg „świeżo zmienionego” pliku (domyślnie {@link RACY_MS}; testy). */
  racyMs?: number;
}

interface FileCursor {
  /** Odcisk zbioru pasujących linii ostatnio zgłoszonego w całości (albo pustego). */
  fp: string;
  /** Skróty pasujących linii (do oznaczenia nowych). */
  lines: string[];
  /** `lines` nie obejmuje wszystkich linii zbioru: bez oznaczeń „(nowa)”. */
  partial?: boolean;
  /** Zgłoszono już przekroczenie twardego limitu dla tego stanu pliku. */
  warn?: boolean;
  /**
   * Zgłaszanie zbioru w porcjach: kolejna porcja od pozycji `offset` w
   * migawce o odcisku kolejności `order` (pasujące linie w kolejności pliku).
   * Gdy plik zmieni się między porcjami, ocena zaczyna się od nowa na nowej
   * migawce; odcisk zbioru zatwierdza się dopiero po jej ostatniej porcji.
   */
  pending?: { order: string; offset: number };
}

export function parseFileConfig(raw: Record<string, unknown>): FileConfig {
  onlyKeys(raw, ["sciezka", "wzorzec"], "zrodlo plik");
  const path = raw.sciezka;
  if (
    typeof path !== "string" || !path.trim() || path.length > 300 ||
    path.startsWith("/") || path.startsWith("~") || path.includes("\0") ||
    path.split("/").some((part) => part === "..")
  ) {
    throw new ConfigError(
      'zrodlo plik: sciezka względna wobec katalogu bota, bez .. (np. "zadania.md")',
    );
  }
  const pattern = raw.wzorzec ?? DEFAULT_PATTERN;
  if (typeof pattern !== "string" || !pattern || pattern.length > 200) {
    throw new ConfigError("zrodlo plik: wzorzec to wyrażenie regularne");
  }
  try {
    new RegExp(pattern, "u");
  } catch (error) {
    throw new ConfigError(
      `zrodlo plik: zły wzorzec: ${
        error instanceof Error ? error.message : error
      }`,
    );
  }
  return { sciezka: path.replace(/^(\.\/)+/, ""), wzorzec: pattern };
}

function asCursor(value: unknown): FileCursor | null {
  if (!value || typeof value !== "object") return null;
  const c = value as Record<string, unknown>;
  if (
    typeof c.fp !== "string" || !Array.isArray(c.lines) ||
    !c.lines.every((l) => typeof l === "string")
  ) return null;
  const cursor: FileCursor = { fp: c.fp, lines: c.lines as string[] };
  if (c.partial === true) cursor.partial = true;
  if (c.warn === true) cursor.warn = true;
  // Porcja bez odcisku kolejności (starszy stan) zaczyna od nowa.
  const p = c.pending as Record<string, unknown> | undefined;
  if (
    p && typeof p === "object" && typeof p.order === "string" &&
    Number.isSafeInteger(p.offset) && (p.offset as number) > 0
  ) cursor.pending = { order: p.order, offset: p.offset as number };
  return cursor;
}

interface Snapshot {
  /** Pasujące linie (do limitu): numer (od 1) i treść. */
  matches: { line: number; text: string }[];
  /** Wszystkich pasujących linii w przeczytanej części (także ponad limit). */
  total: number;
  /** Plik nie istnieje (pusty zbiór). */
  missing: boolean;
  /** Plik dłuższy niż limit bajtów: dalszej części nie przeczytano. */
  truncated: boolean;
}

/** Migawka z obliczonymi skrótami; kolejne porcje korzystają z niej bez odczytu. */
interface Reading {
  /**
   * Ścieżka, rozmiar, czasy i i-węzeł pliku sprzed odczytu; `null`, gdy pliku
   * nie ma albo zmienił się przed chwilą (migawka do jednorazowego użytku).
   */
  stamp: string | null;
  snap: Snapshot;
  hashes: string[];
  /** Odcisk zbioru pasujących linii (bez kolejności). */
  fp: string;
  /** Odcisk pasujących linii w kolejności pliku (wiąże porcje z migawką). */
  order: string;
}

export class FileSource implements Source {
  readonly description: string;
  private readonly pattern: RegExp;
  /** Ostatnia migawka (tylko w pamięci; po restarcie demona – nowy odczyt). */
  private last?: Reading;
  /** Liczba pełnych odczytów pliku (diagnostyka, testy). */
  reads = 0;

  constructor(
    private readonly config: FileConfig,
    private readonly botDir: string,
    private readonly limits: FileLimits = {
      bytes: FILE_BYTES,
      matches: FILE_MATCHES,
    },
  ) {
    this.description = `plik: ${config.sciezka}`;
    this.pattern = new RegExp(config.wzorzec, "u");
  }

  endpoints(): Promise<string[]> {
    return Promise.resolve([]);
  }

  /**
   * Ścieżka rzeczywista pliku po rozwinięciu dowiązań; `null`, gdy pliku nie
   * ma. Rzuca, gdy wskazuje poza katalog bota albo nie jest zwykłym plikiem.
   */
  async resolve(): Promise<string | null> {
    const root = await Deno.realPath(this.botDir);
    let real: string;
    try {
      real = await Deno.realPath(`${root}/${this.config.sciezka}`);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
    if (!real.startsWith(`${root}/`)) {
      throw new Error(
        `plik ${this.config.sciezka} wskazuje poza katalog bota; czujka go nie czyta`,
      );
    }
    const info = await Deno.stat(real);
    if (!info.isFile) {
      throw new Error(`${this.config.sciezka} nie jest zwykłym plikiem`);
    }
    return real;
  }

  /** Strumieniowy odczyt całego pliku (do twardego limitu bajtów). */
  private async snapshot(): Promise<Snapshot> {
    const real = await this.resolve();
    if (!real) {
      return { matches: [], total: 0, missing: true, truncated: false };
    }
    const matches: Snapshot["matches"] = [];
    let total = 0;
    let lineNo = 0;
    const take = (line: string) => {
      lineNo++;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!this.pattern.test(line.slice(0, LINE_CHARS))) return;
      total++;
      if (matches.length < this.limits.matches) {
        matches.push({ line: lineNo, text: line });
      }
    };
    const file = await Deno.open(real, { read: true });
    const decoder = new TextDecoder();
    const chunk = new Uint8Array(64 * 1024);
    let size = 0;
    let truncated = false;
    let rest = "";
    try {
      while (true) {
        const n = await file.read(chunk);
        if (n === null) break;
        const room = this.limits.bytes - size;
        const used = Math.min(n, room);
        size += used;
        const parts = (rest + decoder.decode(chunk.subarray(0, used), {
          stream: true,
        })).split("\n");
        rest = parts.pop()!;
        for (const line of parts) take(line);
        if (used < n || (size >= this.limits.bytes && await moreData(file))) {
          truncated = true;
          break;
        }
      }
    } finally {
      file.close();
    }
    rest += decoder.decode();
    // Ostatnia linia bez końca linii; przy ucięciu – tylko jej początek.
    if (rest) take(rest);
    // Ponowne sprawdzenie: dowiązanie podmienione w trakcie odczytu.
    if ((await this.resolve()) !== real) {
      throw new Error(
        `plik ${this.config.sciezka} zmienił się w trakcie odczytu`,
      );
    }
    return { matches, total, missing: false, truncated };
  }

  /**
   * Tani znacznik aktualności pliku: ścieżka rzeczywista, rozmiar, czas
   * modyfikacji i zmiany stanu, i-węzeł; `null`, gdy pliku nie ma.
   */
  private async stamp(): Promise<{ key: string; changed: number } | null> {
    const real = await this.resolve();
    if (!real) return null;
    const info = await Deno.stat(real);
    const mtime = info.mtime?.getTime() ?? null;
    const ctime = info.ctime?.getTime() ?? null;
    return {
      key: JSON.stringify([
        real,
        info.size,
        mtime,
        ctime,
        info.ino ?? null,
        info.dev,
      ]),
      // Bez czasów pliku: jak zmieniony przed chwilą (bez ponownego użycia).
      changed: Math.max(mtime ?? Infinity, ctime ?? Infinity),
    };
  }

  /** Pełny odczyt pliku i skróty pasujących linii; zapamiętany jako migawka. */
  private async read(): Promise<Reading> {
    // Znacznik sprzed odczytu: zmiana w trakcie odczytu wymusi kolejny.
    const before = await this.stamp();
    const racy = this.limits.racyMs ?? RACY_MS;
    const stamp = before && before.changed < Date.now() - racy
      ? before.key
      : null;
    const snap = await this.snapshot();
    this.reads++;
    const hashes = await Promise.all(snap.matches.map((m) => digest(m.text)));
    const fp = await digest(
      JSON.stringify([[...hashes].sort(), snap.total, snap.truncated]),
    );
    const order = await digest(
      JSON.stringify([hashes, snap.total, snap.truncated]),
    );
    const reading = { stamp, snap, hashes, fp, order };
    this.last = stamp ? reading : undefined;
    return reading;
  }

  /**
   * Pasujące linie w porcjach po `limit`, wszystkie z jednej migawki pliku:
   * kolejna porcja czyta plik ponownie tylko, gdy zmienił się jego znacznik, a
   * gdy zmieniła się treść (kolejność pasujących linii), ocena zaczyna się od
   * nowa na nowej migawce. Odcisk zbioru zatwierdza się dopiero po ostatniej
   * porcji, więc żadna pasująca linia nie trafia do niego bez oceny filtrami.
   */
  async poll(cursor: unknown, limit = FILE_LINES): Promise<PollResult> {
    const saved = asCursor(cursor);
    const pending = saved?.pending;
    const reuse = pending && this.last?.order === pending.order &&
      this.last.stamp === (await this.stamp())?.key;
    const { snap, hashes, fp, order } = reuse && this.last
      ? this.last
      : await this.read();
    const over = snap.truncated || snap.total > snap.matches.length;
    const committed: FileCursor = {
      fp,
      lines: hashes.slice(0, KNOWN_LINES),
      ...(hashes.length > KNOWN_LINES ? { partial: true as const } : {}),
      ...(over ? { warn: true as const } : {}),
    };
    const origin = {
      kind: "plik",
      parts: [
        { name: "ścieżka", value: this.config.sciezka, limit: 300 },
        { name: "pasujących linii", value: String(snap.total) },
        { name: "odcisk", value: fp },
      ],
    };
    // Przekroczenie twardego limitu budzi samo (raz na stan pliku); uwaga o
    // porcjach – tylko przy wybudzeniu z trafieniem.
    const warnings: string[] = [];
    if (snap.truncated) {
      warnings.push(
        `Plik ${this.config.sciezka} ma ponad ${this.limits.bytes} bajtów; czujka sprawdziła tylko początek, dalszej części nie widzi – odczytaj ją sama.`,
      );
    }
    if (snap.total > snap.matches.length) {
      warnings.push(
        `Pasujących linii jest ${snap.total}; czujka śledzi tylko pierwsze ${snap.matches.length}, resztę odczytaj z pliku ${this.config.sciezka}.`,
      );
    }
    const offset = pending?.order === order ? pending.offset : 0;
    if (!offset && (!snap.matches.length || saved?.fp === fp)) {
      // Nic nowego do zgłoszenia; przekroczenie limitu budzi raz na stan.
      const notes = over && !saved?.warn ? warnings : [];
      return { items: [], cursor: committed, notes, more: false, origin };
    }
    const end = Math.min(offset + Math.max(1, limit), snap.matches.length);
    const more = end < snap.matches.length;
    const known = saved?.partial ? null : new Set(saved?.lines ?? []);
    const items: Item[] = snap.matches.slice(offset, end).map((m, i) => ({
      ref: `linia ${m.line}${
        !known || known.has(hashes[offset + i]) ? "" : " (nowa)"
      }`,
      fields: { tresc: m.text },
      text: m.text,
    }));
    const notes = offset ? [] : [...warnings];
    const info: string[] = [];
    if (snap.matches.length > FILE_LINES) {
      info.push(
        `Pasujących linii jest ${snap.matches.length}; czujka zgłasza je po kolei, porcjami w kolejnych wybudzeniach.`,
      );
    }
    const next: FileCursor = more
      ? {
        fp: saved?.fp ?? "",
        lines: saved?.lines ?? [],
        ...(saved?.partial ? { partial: true as const } : {}),
        ...(saved?.warn ? { warn: true as const } : {}),
        pending: { order, offset: end },
      }
      : committed;
    return {
      items,
      cursor: next,
      notes,
      ...(info.length ? { info } : {}),
      more,
      origin,
      heading: "Pasujące linie",
    };
  }

  /**
   * W ciszy: sprawdza, że plik da się przeczytać (brak pliku to nie błąd), i
   * zwraca kursor równoważny pustemu – nic nie jest uznane za zgłoszone.
   */
  async establish(): Promise<unknown> {
    await this.read();
    return { fp: "", lines: [] } satisfies FileCursor;
  }

  async recent(count: number): Promise<Item[]> {
    const snap = await this.snapshot();
    return snap.matches.slice(0, count).map((m) => ({
      ref: `linia ${m.line}`,
      fields: { tresc: m.text },
      text: m.text,
    }));
  }
}

/** Czy za granicą limitu są jeszcze dane (bez ich zachowywania). */
async function moreData(file: Deno.FsFile): Promise<boolean> {
  return (await file.read(new Uint8Array(1))) !== null;
}
