/** Plik bota `czujki.toml`: lista czujek ([[czujka]]) ze źródłem i filtrami. */
import { parse } from "@std/toml";
import { buildFilter } from "./filters/filter.ts";
import { JEV_KEY } from "./filters/jev.ts";
import { buildSource, type SourceDeps } from "./sources/source.ts";
import {
  ConfigError,
  type Filter,
  type FilterDeps,
  type Source,
} from "./types.ts";
import { onlyKeys } from "./validate.ts";
import { validThread } from "./wake.ts";

export interface Watch {
  /** `<katalog-bota>/<nazwa>` */
  id: string;
  thread: string;
  intervalMs: number;
  instruction: string;
  source: Source;
  filters: Filter[];
  secretKeys: string[];
}

export type Deps = SourceDeps & FilterDeps;

export const MIN_INTERVAL_MS = 30_000;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function parseInterval(value: unknown): number {
  const match = typeof value === "string"
    ? /^([0-9]+)(s|m|h)$/.exec(value)
    : null;
  if (!match) throw new ConfigError(`co: oczekiwano np. "30s", "2m", "1h"`);
  const ms = Number(match[1]) *
    { s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "s"];
  if (ms < MIN_INTERVAL_MS) throw new ConfigError("co: najmniej 30s");
  return ms;
}

export function parseBotFile(bot: string, text: string, deps: Deps): Watch[] {
  let doc: Record<string, unknown>;
  try {
    doc = parse(text);
  } catch (error) {
    throw new ConfigError(
      `błąd składni TOML: ${error instanceof Error ? error.message : error}`,
    );
  }
  onlyKeys(doc, ["czujka"], "czujki.toml");
  const list = doc.czujka ?? [];
  if (!Array.isArray(list)) throw new ConfigError("czujka: użyj [[czujka]]");
  const seen = new Set<string>();
  return list.map((raw, index) => {
    const where = `czujka #${index + 1}`;
    try {
      return parseWatch(bot, raw, deps, seen);
    } catch (error) {
      if (error instanceof ConfigError) {
        throw new ConfigError(`${where}: ${error.message}`);
      }
      throw error;
    }
  });
}

function parseWatch(
  bot: string,
  raw: unknown,
  deps: Deps,
  seen: Set<string>,
): Watch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("oczekiwano tabeli");
  }
  const r = raw as Record<string, unknown>;
  onlyKeys(
    r,
    ["nazwa", "watek", "co", "wiadomosc", "zrodlo", "filtr"],
    "czujka",
  );
  if (typeof r.nazwa !== "string" || !NAME.test(r.nazwa)) {
    throw new ConfigError("nazwa: małe litery, cyfry, - i _ (do 64 znaków)");
  }
  if (seen.has(r.nazwa)) throw new ConfigError(`powtórzona nazwa ${r.nazwa}`);
  seen.add(r.nazwa);
  if (typeof r.watek !== "string" || !validThread(r.watek)) {
    throw new ConfigError("watek: podaj identyfikator wątku bota");
  }
  const instruction = r.wiadomosc ?? "";
  if (typeof instruction !== "string" || instruction.length > 2_000) {
    throw new ConfigError("wiadomosc: napis do 2000 znaków");
  }
  const filters = r.filtr ?? [];
  if (!Array.isArray(filters)) {
    throw new ConfigError("filtr: użyj [[czujka.filtr]]");
  }
  const built = buildSource(r.zrodlo, deps);
  const filterList = filters.map((f) => buildFilter(f, deps));
  const usesJev = filters.some((f) =>
    (f as Record<string, unknown>)?.typ === "jev"
  );
  return {
    id: `${bot}/${r.nazwa}`,
    thread: r.watek,
    intervalMs: r.co === undefined ? 120_000 : parseInterval(r.co),
    instruction: instruction.trim(),
    source: built.source,
    filters: filterList,
    secretKeys: [...built.secretKeys, ...(usesJev ? [JEV_KEY] : [])],
  };
}
