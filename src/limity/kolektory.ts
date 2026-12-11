/**
 * Kolektory limitów: tylko odczyt danych, które już istnieją. `cache` czyta
 * pliki `<dostawca>.json` serwera T3 (pole `usageLimits`), `usage` – migawkę
 * `GET /v1/usage` usługi zbierającej zużycie. Żaden kolektor nie odpytuje
 * dostawców modeli ani nie uruchamia modelu. Z plików cache czytamy wyłącznie
 * pola stanu i limitów; pól tożsamości konta nie odczytujemy.
 */
import type { SecretReader } from "../types.ts";
import type { CacheCollector, UsageCollector } from "./konfig.ts";

export interface Reading {
  /** `<kolektor>:<dostawca>/<okno>` */
  ref: string;
  usedPercent: number;
  /** ms od epoki; `null` = źródło nie podało terminu resetu. */
  resetsAt: number | null;
  /** Kiedy dostawca został zmierzony (nie: kiedy czytaliśmy plik). */
  measuredAt: number;
  /** Źródło samo oznaczyło odczyt jako nieaktualny. */
  stale: boolean;
  /** Błąd zgłoszony przez źródło przy tym pomiarze (oczyszczony). */
  sourceError?: string;
}

export interface CollectorResult {
  name: string;
  readings: Reading[];
  /** Błąd całego kolektora (bez sekretów). */
  error?: string;
  /** Odkryte instancje i ich stan, np. `dostawca: gotowy, okna: a, b`. */
  discovered: string[];
}

const SAFE = /[^A-Za-z0-9 _.,:/()%+-]/g;
const safe = (value: unknown, limit = 60) =>
  String(value ?? "").replace(SAFE, "?").slice(0, limit);

const time = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const percent = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 &&
    value <= 100
    ? value
    : null;

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

export interface CacheDeps {
  readTextFile?: (path: string) => Promise<string>;
  readDir?: (path: string) => AsyncIterable<{ name: string; isFile: boolean }>;
}

const PROVIDER = /^[A-Za-z0-9_-]{1,40}$/;

/** Odczyt jednego pliku cache: tylko stan i limity, bez tożsamości konta. */
export function parseCacheFile(
  collector: string,
  provider: string,
  text: string,
): { readings: Reading[]; line: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { readings: [], line: `${provider}: plik nieczytelny` };
  }
  if (!isObject(doc)) {
    return { readings: [], line: `${provider}: plik nieczytelny` };
  }
  if (doc.enabled === false) {
    return { readings: [], line: `${provider}: wyłączony` };
  }
  const status = safe(doc.status ?? "?", 20);
  const limits = doc.usageLimits;
  if (!isObject(limits)) {
    return {
      readings: [],
      line: `${provider}: ${status}, brak danych o limitach`,
    };
  }
  if (isObject(limits.unavailable)) {
    return {
      readings: [],
      line: `${provider}: ${status}, limity niedostępne (${
        safe(limits.unavailable.reason, 30)
      })`,
    };
  }
  const measuredAt = time(limits.checkedAt);
  const windows = Array.isArray(limits.windows) ? limits.windows : [];
  const readings: Reading[] = [];
  const names: string[] = [];
  for (const w of windows) {
    if (!isObject(w) || typeof w.id !== "string" || !PROVIDER.test(w.id)) {
      continue;
    }
    names.push(w.id);
    const used = percent(w.usedPercent);
    if (used === null || measuredAt === null) continue;
    readings.push({
      ref: `${collector}:${provider}/${w.id}`,
      usedPercent: used,
      resetsAt: time(w.resetsAt),
      measuredAt,
      stale: false,
    });
  }
  return {
    readings,
    line: names.length
      ? `${provider}: ${status}, okna: ${names.join(", ")}`
      : `${provider}: ${status}, brak okien limitów`,
  };
}

export async function collectCache(
  c: CacheCollector,
  deps: CacheDeps = {},
): Promise<CollectorResult> {
  const readText = deps.readTextFile ?? Deno.readTextFile;
  const readDir = deps.readDir ?? Deno.readDir;
  const result: CollectorResult = {
    name: c.name,
    readings: [],
    discovered: [],
  };
  const providers: string[] = [];
  try {
    for await (const entry of readDir(c.dir)) {
      const match = /^(.+)\.json$/.exec(entry.name);
      if (entry.isFile && match && PROVIDER.test(match[1])) {
        providers.push(match[1]);
      }
    }
  } catch (error) {
    result.error = `nie można odczytać katalogu cache (${
      error instanceof Error ? error.name : "błąd"
    })`;
    return result;
  }
  for (const provider of providers.sort()) {
    let text: string;
    try {
      text = await readText(`${c.dir}/${provider}.json`);
    } catch {
      result.discovered.push(`${provider}: plik nieczytelny`);
      continue;
    }
    const parsed = parseCacheFile(c.name, provider, text);
    result.readings.push(...parsed.readings);
    result.discovered.push(parsed.line);
  }
  if (!providers.length) result.error = "katalog cache jest pusty";
  return result;
}

export interface UsageDeps {
  fetch?: typeof fetch;
  secret: SecretReader;
  timeoutMs?: number;
}

/** Migawka usługi zużycia w wersji 1. */
export function parseUsageSnapshot(
  collector: string,
  doc: unknown,
): { readings: Reading[]; discovered: string[] } {
  if (!isObject(doc) || doc.version !== 1 || !Array.isArray(doc.meters)) {
    throw new Error("nieznany format migawki (oczekiwano version 1)");
  }
  const readings: Reading[] = [];
  const discovered: string[] = [];
  for (const m of doc.meters) {
    if (!isObject(m) || typeof m.id !== "string" || !PROVIDER.test(m.id)) {
      continue;
    }
    const stale = m.stale === true;
    const sourceError = m.error ? safe(m.error, 40) : undefined;
    const error = sourceError ? `, błąd ${sourceError}` : "";
    const measuredAt = time(m.updatedAt);
    const windows = Array.isArray(m.windows) ? m.windows : [];
    const names: string[] = [];
    for (const w of windows) {
      if (
        !isObject(w) || typeof w.label !== "string" || !PROVIDER.test(w.label)
      ) continue;
      names.push(w.label);
      const used = percent(w.usedPercent);
      if (used === null || measuredAt === null) continue;
      readings.push({
        ref: `${collector}:${m.id}/${w.label}`,
        usedPercent: used,
        resetsAt: time(w.resetsAt),
        measuredAt,
        stale: stale || sourceError !== undefined,
        ...(sourceError ? { sourceError } : {}),
      });
    }
    const kind = names.length
      ? `okna: ${names.join(", ")}`
      : isObject(m.balance)
      ? "saldo (środki przedpłacone)"
      : "brak danych";
    discovered.push(
      `${m.id}: ${kind}${stale ? ", nieaktualne" : ""}${error}`,
    );
  }
  return { readings, discovered };
}

export async function collectUsage(
  c: UsageCollector,
  deps: UsageDeps,
): Promise<CollectorResult> {
  const result: CollectorResult = {
    name: c.name,
    readings: [],
    discovered: [],
  };
  try {
    const login = await deps.secret(c.loginKey);
    const password = await deps.secret(c.passwordKey);
    const basic = btoa(
      String.fromCharCode(...new TextEncoder().encode(`${login}:${password}`)),
    );
    const response = await (deps.fetch ?? fetch)(c.url, {
      headers: { authorization: `Basic ${basic}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(deps.timeoutMs ?? 20_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const parsed = parseUsageSnapshot(c.name, await response.json());
    result.readings = parsed.readings;
    result.discovered = parsed.discovered;
  } catch (error) {
    // Komunikat bez treści odpowiedzi i bez danych logowania.
    result.error = error instanceof Error
      ? safe(error.message, 120)
      : "błąd odczytu";
  }
  return result;
}

/** host:port do uprawnień sieciowych usługi. */
export function usageEndpoint(c: UsageCollector): string {
  const url = new URL(c.url);
  return `${url.hostname}:${url.port || "443"}`;
}
