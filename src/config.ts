/** Plik bota `czujki.toml`: lista czujek ([[czujka]]) ze źródłem i filtrami. */
import { parse } from "@std/toml";
import {
  parseQuiet,
  parseSchedule,
  type Quiet,
  type Schedule,
  validZone,
} from "./czas.ts";
import { buildFilter } from "./filters/filter.ts";
import { parsePauses, type PauseWindow } from "./okna_ciszy.ts";
import { JEV_KEY } from "./filters/jev.ts";
import { buildSource, type SourceDeps } from "./sources/source.ts";
import {
  ConfigError,
  type Filter,
  type FilterDeps,
  type Source,
} from "./types.ts";
import { onlyKeys } from "./validate.ts";
import { validEnvironment, validThread } from "./wake.ts";

export interface Watch {
  /** `<katalog-bota>/<nazwa>` */
  id: string;
  thread: string;
  /** Środowisko T3 wątku, gdy jest inne niż lokalne (połączone środowisko). */
  environment?: string;
  /** Odstęp między przebiegami, gdy nie ma harmonogramu `o`. */
  intervalMs: number;
  /**
   * Cotygodniowe okna ciszy (z czujki albo z pliku bota): czujka zbiera, ale
   * nie budzi. Brak pola = brak okien.
   */
  pauses?: PauseWindow[];
  /** Stałe godziny przebiegów (zamiast `co`). */
  schedule?: Schedule;
  /** Okno ciszy: poza nim czujka nie sprawdza i nie budzi. */
  quiet?: Quiet;
  /** Odcisk planu przebiegów (`co`, `o` ze strefą lub kalendarz źródła). */
  plan: string;
  instruction: string;
  source: Source;
  filters: Filter[];
  secretKeys: string[];
  /** Zmienia się razem z konfiguracją czujki (wykrywa zmianę w trakcie przebiegu). */
  signature: string;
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

/** Czujka, której konfiguracja jest błędna; pozostałe czujki z pliku działają. */
export interface BrokenWatch {
  /** `<katalog-bota>/<nazwa>` */
  id: string;
  error: string;
}

export interface BotConfig {
  watches: Watch[];
  broken: BrokenWatch[];
}

/**
 * Plik bota z błędami rozdzielonymi na czujki. Błąd całego pliku (składnia,
 * struktura, nazwa czujki zła albo powtórzona) rzuca; błąd w ustawieniach
 * czujki o poprawnej, niepowtórzonej nazwie wyłącza tylko tę czujkę.
 * `botDir`: katalog bota, względem którego źródło `plik` liczy ścieżki.
 */
export function parseBot(
  bot: string,
  text: string,
  deps: Deps,
  botDir?: string,
): BotConfig {
  let doc: Record<string, unknown>;
  try {
    doc = parse(text);
  } catch (error) {
    throw new ConfigError(
      `błąd składni TOML: ${error instanceof Error ? error.message : error}`,
    );
  }
  onlyKeys(doc, ["czujka", "okno_ciszy"], "czujki.toml");
  // Okna ciszy pliku: błąd psuje tylko czujki, które nie mają własnej listy.
  const inherited: Inherited = { raw: doc.okno_ciszy };
  if (doc.okno_ciszy !== undefined) {
    try {
      inherited.pauses = parsePauses(doc.okno_ciszy);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      inherited.error = `(okna ciszy pliku) ${error.message}`;
    }
  }
  const list = doc.czujka ?? [];
  if (!Array.isArray(list)) throw new ConfigError("czujka: użyj [[czujka]]");
  // Najpierw nazwy całego pliku: tylko przy jednoznacznych nazwach błąd
  // czujki da się przypisać jej samej.
  const names = list.map((raw, index) => {
    const where = `czujka #${index + 1}`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ConfigError(`${where}: oczekiwano tabeli`);
    }
    const name = (raw as Record<string, unknown>).nazwa;
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new ConfigError(
        `${where}: nazwa: małe litery, cyfry, - i _ (do 64 znaków)`,
      );
    }
    return name;
  });
  const seen = new Set<string>();
  names.forEach((name, index) => {
    if (seen.has(name)) {
      throw new ConfigError(`czujka #${index + 1}: powtórzona nazwa ${name}`);
    }
    seen.add(name);
  });
  const out: BotConfig = { watches: [], broken: [] };
  const watchDeps = botDir ? { ...deps, botDir } : deps;
  list.forEach((raw, index) => {
    try {
      out.watches.push(parseWatch(bot, raw, watchDeps, inherited));
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      out.broken.push({
        id: `${bot}/${names[index]}`,
        error: `czujka #${index + 1} (${names[index]}): ${error.message}`,
      });
    }
  });
  return out;
}

/** Jak `parseBot`, ale pierwszy błąd czujki też rzuca (testy, przykłady). */
export function parseBotFile(
  bot: string,
  text: string,
  deps: Deps,
  botDir?: string,
): Watch[] {
  const { watches, broken } = parseBot(bot, text, deps, botDir);
  if (broken.length) throw new ConfigError(broken[0].error);
  return watches;
}

/** Okna ciszy z poziomu pliku bota, dziedziczone przez czujki. */
interface Inherited {
  raw: unknown;
  pauses?: PauseWindow[];
  error?: string;
}

function parseWatch(
  bot: string,
  raw: unknown,
  deps: Deps,
  inherited: Inherited = { raw: undefined },
): Watch {
  const r = raw as Record<string, unknown>;
  onlyKeys(
    r,
    [
      "nazwa",
      "watek",
      "srodowisko",
      "co",
      "o",
      "strefa",
      "cisza",
      "okno_ciszy",
      "wiadomosc",
      "zrodlo",
      "filtr",
    ],
    "czujka",
  );
  if (typeof r.watek !== "string" || !validThread(r.watek)) {
    throw new ConfigError("watek: podaj identyfikator wątku bota");
  }
  if (r.srodowisko !== undefined && !validEnvironment(r.srodowisko)) {
    throw new ConfigError(
      "srodowisko: identyfikator połączonego środowiska T3 (t3 environment list)",
    );
  }
  const instruction = r.wiadomosc ?? "";
  if (typeof instruction !== "string" || instruction.length > 2_000) {
    throw new ConfigError("wiadomosc: napis do 2000 znaków");
  }
  const filters = r.filtr ?? [];
  if (!Array.isArray(filters)) {
    throw new ConfigError("filtr: użyj [[czujka.filtr]]");
  }
  if (r.co !== undefined && r.o !== undefined) {
    throw new ConfigError("podaj co albo o, nie oba");
  }
  if ((r.o !== undefined || r.cisza !== undefined) && r.strefa === undefined) {
    throw new ConfigError(
      `strefa: wymagana przy o i cisza, np. "Europe/Warsaw"`,
    );
  }
  if (r.strefa !== undefined && !validZone(r.strefa)) {
    throw new ConfigError(`strefa: nazwa strefy IANA, np. "Europe/Warsaw"`);
  }
  const zone = r.strefa as string;
  const schedule = r.o === undefined ? undefined : parseSchedule(r.o, zone);
  const quiet = r.cisza === undefined ? undefined : parseQuiet(r.cisza, zone);
  const intervalMs = r.co === undefined ? 120_000 : parseInterval(r.co);
  // Własna lista czujki zastępuje okna pliku; `okno_ciszy = []` je wyłącza.
  if (r.okno_ciszy === undefined && inherited.error) {
    throw new ConfigError(inherited.error);
  }
  const pauses = r.okno_ciszy === undefined
    ? inherited.pauses ?? []
    : parsePauses(r.okno_ciszy);
  const built = buildSource(r.zrodlo, {
    ...deps,
    zone,
    watchId: `${bot}/${r.nazwa}`,
    ...(pauses.length ? { pauses } : {}),
  });
  if (
    built.source.calendar && (r.co !== undefined || schedule || filters.length)
  ) {
    throw new ConfigError("zrodlo szabat: nie podawaj co, o ani filtrów");
  }
  const filterList = filters.map((f) => buildFilter(f, deps));
  const usesJev = filters.some((f) =>
    (f as Record<string, unknown>)?.typ === "jev"
  );
  if (usesJev && built.source.noModelFilters) {
    throw new ConfigError(
      `zrodlo ${
        String((r.zrodlo as Record<string, unknown>).typ)
      }: filtr jev wywołuje model – przy tym źródle niedozwolony (sygnał nie może kosztować wywołań modeli)`,
    );
  }
  return {
    id: `${bot}/${r.nazwa}`,
    thread: r.watek,
    ...(r.srodowisko ? { environment: r.srodowisko as string } : {}),
    intervalMs,
    ...(schedule ? { schedule } : {}),
    ...(quiet ? { quiet } : {}),
    ...(pauses.length ? { pauses } : {}),
    plan: built.source.calendar?.plan ??
      (schedule ? `o ${JSON.stringify(schedule)}` : `co ${intervalMs}`),
    instruction: instruction.trim(),
    source: built.source,
    filters: filterList,
    secretKeys: [...built.secretKeys, ...(usesJev ? [JEV_KEY] : [])],
    // Zmiana okien pliku też jest zmianą konfiguracji czujki; bez nich
    // podpis jest taki jak dawniej.
    signature: JSON.stringify(
      r.okno_ciszy === undefined && inherited.raw !== undefined
        ? { ...r, okno_ciszy_pliku: inherited.raw }
        : r,
    ),
  };
}

export interface BotScan {
  bot: string;
  path: string;
  watches: Watch[];
  /** Czujki z błędem w ustawieniach (pozostałe z pliku działają). */
  broken: BrokenWatch[];
  error?: string;
}

/** Wszystkie pliki czujki.toml w katalogu botów (do instaluj, sprawdz, status). */
export async function scanBots(dir: string, deps: Deps): Promise<BotScan[]> {
  const out: BotScan[] = [];
  const names: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.name.startsWith(".") && !entry.isFile) names.push(entry.name);
  }
  for (const bot of names.sort()) {
    const path = `${dir}/${bot}/czujki.toml`;
    let text: string;
    try {
      text = await Deno.readTextFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue;
      out.push({ bot, path, watches: [], broken: [], error: String(error) });
      continue;
    }
    try {
      out.push({ bot, path, ...parseBot(bot, text, deps, `${dir}/${bot}`) });
    } catch (error) {
      out.push({
        bot,
        path,
        watches: [],
        broken: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return out;
}
