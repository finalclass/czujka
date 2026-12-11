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
/** Najwyżej tyle bajtów pliku; dalszej części czujka nie czyta (z uwagą). */
export const FILE_BYTES = 1_000_000;
/** Najwyżej tyle pasujących linii jako elementy; reszta liczona w uwadze. */
export const FILE_LINES = 500;
/** Wzorzec sprawdzany na początku linii tej długości. */
const LINE_CHARS = 2_000;

export interface FileConfig {
  /** Ścieżka względem katalogu bota. */
  sciezka: string;
  wzorzec: string;
}

interface FileCursor {
  /** Odcisk zbioru pasujących linii ostatnio zgłoszonego (albo pustego). */
  fp: string;
  /** Skróty pasujących linii (do oznaczenia nowych). */
  lines: string[];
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
  return typeof c.fp === "string" && Array.isArray(c.lines) &&
      c.lines.every((l) => typeof l === "string")
    ? { fp: c.fp, lines: c.lines as string[] }
    : null;
}

interface Snapshot {
  /** Pasujące linie: numer (od 1) i treść. */
  matches: { line: number; text: string }[];
  /** Plik nie istnieje (pusty zbiór). */
  missing: boolean;
  /** Plik dłuższy niż {@link FILE_BYTES}. */
  truncated: boolean;
}

export class FileSource implements Source {
  readonly description: string;
  private readonly pattern: RegExp;

  constructor(
    private readonly config: FileConfig,
    private readonly botDir: string,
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

  private async snapshot(): Promise<Snapshot> {
    const real = await this.resolve();
    if (!real) return { matches: [], missing: true, truncated: false };
    const file = await Deno.open(real, { read: true });
    const buffer = new Uint8Array(FILE_BYTES + 1);
    let size = 0;
    try {
      while (size < buffer.length) {
        const n = await file.read(buffer.subarray(size));
        if (n === null) break;
        size += n;
      }
    } finally {
      file.close();
    }
    // Ponowne sprawdzenie: dowiązanie podmienione w trakcie odczytu.
    if ((await this.resolve()) !== real) {
      throw new Error(
        `plik ${this.config.sciezka} zmienił się w trakcie odczytu`,
      );
    }
    const truncated = size > FILE_BYTES;
    const text = new TextDecoder().decode(
      buffer.subarray(0, Math.min(size, FILE_BYTES)),
    );
    const matches: Snapshot["matches"] = [];
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (this.pattern.test(line.slice(0, LINE_CHARS))) {
        matches.push({ line: index + 1, text: line });
      }
    }
    return { matches, missing: false, truncated };
  }

  async poll(cursor: unknown, _limit?: number): Promise<PollResult> {
    const saved = asCursor(cursor);
    const snap = await this.snapshot();
    const hashes = await Promise.all(snap.matches.map((m) => digest(m.text)));
    const fp = await digest(JSON.stringify([...hashes].sort()));
    const next: FileCursor = { fp, lines: hashes.slice(0, FILE_LINES) };
    const origin = {
      kind: "plik",
      parts: [
        { name: "ścieżka", value: this.config.sciezka, limit: 300 },
        { name: "pasujących linii", value: String(snap.matches.length) },
        { name: "odcisk", value: fp },
      ],
    };
    if (!snap.matches.length || saved?.fp === fp) {
      return { items: [], cursor: next, notes: [], more: false, origin };
    }
    const known = new Set(saved?.lines ?? []);
    const items: Item[] = snap.matches.slice(0, FILE_LINES).map((m, i) => ({
      ref: `linia ${m.line}${known.has(hashes[i]) ? "" : " (nowa)"}`,
      fields: { tresc: m.text },
      text: m.text,
    }));
    const notes: string[] = [];
    if (snap.matches.length > FILE_LINES) {
      notes.push(
        `Pasujących linii jest ${snap.matches.length}; czujka podaje pierwsze ${FILE_LINES}, resztę odczytaj z pliku ${this.config.sciezka}.`,
      );
    }
    if (snap.truncated) {
      notes.push(
        `Plik ${this.config.sciezka} ma ponad ${FILE_BYTES} bajtów; czujka sprawdziła tylko początek.`,
      );
    }
    return {
      items,
      cursor: next,
      notes,
      more: false,
      origin,
      heading: "Pasujące linie",
    };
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
