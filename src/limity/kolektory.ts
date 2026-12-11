/**
 * Kolektory limitów: tylko odczyt danych, które już istnieją. `cache` czyta
 * pliki `<dostawca>.json` serwera T3 (pole `usageLimits`), `usage` – migawkę
 * `GET /v1/usage` usługi zbierającej zużycie. Żaden kolektor nie odpytuje
 * dostawców modeli ani nie uruchamia modelu. Z plików cache czytamy pola stanu
 * i limitów; z pól tożsamości konta liczymy tylko jednokierunkowy znacznik
 * (skrót), który nie trafia do statusu ani do wiadomości.
 *
 * Tekst pochodzący ze źródła nigdy nie trafia do historii ani do statusu:
 * znane kody błędów zamieniamy na własne komunikaty, pozostałe na komunikat
 * ogólny. Każdy odczyt ma limit bajtów, rekordów i czasu.
 */
import { createHash } from "node:crypto";
import type { SecretReader } from "../types.ts";
import type { CacheCollector, UsageCollector } from "./konfig.ts";
import { requestKey } from "./konfig.ts";

export interface Reading {
  /** `<kolektor>:<dostawca>/<okno>` */
  ref: string;
  usedPercent: number;
  /** ms od epoki; `null` = źródło nie podało terminu resetu. */
  resetsAt: number | null;
  /** Kiedy dostawca został zmierzony (nie: kiedy czytaliśmy plik). */
  measuredAt: number;
  /** Odczyt niewiarygodny (źródło oznaczyło go jako nieaktualny, błąd, reset w przeszłości). */
  stale: boolean;
  /** Dlaczego niewiarygodny – zawsze własny komunikat, nie tekst źródła. */
  problem?: string;
  /** To samo okno podane w jednej migawce kilka razy z różnymi wartościami. */
  conflict?: boolean;
  /**
   * Znacznik konta, z którego pochodzi pomiar: jednokierunkowy skrót, nigdy
   * dane źródłowe. Brak – źródło nie podało tożsamości konta.
   */
  account?: string;
}

/**
 * Znacznik konta: skrót SHA-256 z przedrostkiem domenowym, obcięty do 128
 * bitów. Służy tylko do porównania „to samo konto czy inne”.
 */
export function accountTag(kind: "cache" | "usage", parts: unknown[]): string {
  return createHash("sha256")
    .update(`czujka-botow/konto-${kind}/v1\n${JSON.stringify(parts)}`)
    .digest("hex")
    .slice(0, 32);
}

const nonEmpty = (v: unknown): string | null =>
  typeof v === "string" && v ? v : null;

export interface CollectorResult {
  name: string;
  readings: Reading[];
  /** Błąd całego kolektora (własny komunikat, bez sekretów i treści źródła). */
  error?: string;
  /** Odkryte instancje i ich stan, np. `dostawca: gotowy, okna: a, b`. */
  discovered: string[];
}

/** Największy plik cache i ciało odpowiedzi (bajty). */
export const MAX_BYTES = 1024 * 1024;
/** Największy plik logowania (bajty). */
const MAX_LOGIN_BYTES = 64 * 1024;
/** Najwięcej plików `<dostawca>.json` w katalogu cache. */
export const MAX_FILES = 100;
/** Najwięcej okien jednego dostawcy albo miernika. */
export const MAX_WINDOWS = 50;
/** Najwięcej mierników w migawce usługi. */
export const MAX_METERS = 100;
/** Najdłuższa praca kolektora cache. */
export const CACHE_TIME_MS = 10_000;

/** Komunikaty dla znanych kodów błędów usługi zużycia. */
const USAGE_ERRORS: Record<string, string> = {
  credentials_missing: "źródło nie ma danych logowania do dostawcy",
  login_required: "źródło wymaga ponownego zalogowania do dostawcy",
  auth_expired: "logowanie źródła do dostawcy wygasło",
  auth_refresh_failed: "źródło nie odnowiło logowania do dostawcy",
  credentials_write_failed: "źródło nie zapisało danych logowania",
  provider_unavailable: "dostawca niedostępny dla źródła",
  temporarily_unavailable: "dostawca chwilowo niedostępny",
  source_offline: "źródło nie dosyła danych",
  invalid_response: "dostawca zwrócił nieczytelne dane",
  invalid_configuration: "źródło ma błędną konfigurację",
  push_failed: "źródło nie przesłało danych",
  unknown_provider: "nieznany dostawca w źródle",
};

/** Własny komunikat dla kodu błędu źródła; tekst źródła nigdy nie przechodzi. */
export function sourceProblem(code: unknown): string {
  return typeof code === "string" && Object.hasOwn(USAGE_ERRORS, code)
    ? USAGE_ERRORS[code]
    : "błąd źródła (nieznany kod)";
}

/** Stan dostawcy z pliku cache: tylko znane wartości kontraktu T3. */
const PROVIDER_STATES: Record<string, string> = {
  ready: "gotowy",
  warning: "ostrzeżenie",
  error: "błąd",
  disabled: "wyłączony",
};
/** Powód niedostępności limitów w pliku cache: tylko znane wartości. */
const UNAVAILABLE_REASONS: Record<string, string> = {
  unsupported: "dostawca nie podaje limitów",
  probeFailed: "nieudane sprawdzenie limitów",
};

/**
 * Linia opisu kolektora z zapisanego stanu (np. sprzed zamkniętej listy
 * powodów): stan dostawcy i powód niedostępności spoza zamkniętych list
 * zamienione na opis ogólny, zanim cokolwiek je pokaże.
 */
export function safeDiscovered(line: string): string {
  const m = /^(.*?): ([^,]*), limity niedostępne \((.*)\)$/s.exec(line);
  if (!m) return line;
  const allowed = (map: Record<string, string>, v: string, other: string) =>
    Object.values(map).includes(v) ? v : other;
  return `${m[1]}: ${
    allowed(PROVIDER_STATES, m[2], "stan nieznany")
  }, limity niedostępne (${allowed(UNAVAILABLE_REASONS, m[3], "inny powód")})`;
}

/** Własny opis znanej wartości; wszystko inne → jeden ogólny opis. */
const known = (map: Record<string, string>, value: unknown, other: string) =>
  typeof value === "string" && Object.hasOwn(map, value) ? map[value] : other;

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

/** Błąd z komunikatem przygotowanym przez kolektor (bezpiecznym do pokazania). */
class CollectorError extends Error {}

/** Czyta plik, przerywając po `max` bajtach (reszty nie wczytuje). */
export async function readBounded(path: string, max: number): Promise<string> {
  const file = await Deno.open(path, { read: true });
  return await readStream(file.readable, max);
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
  max: number,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new CollectorError(`za duże dane (ponad ${max} B)`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

/**
 * Jedno okno podane kilka razy w tej samej migawce: identyczne wpisy łączymy,
 * sprzeczne zamieniamy na jeden odczyt oznaczony jako sprzeczny (nigdy nie
 * wybieramy „ostatniego”).
 */
export function mergeDuplicates(readings: Reading[]): Reading[] {
  const byRef = new Map<string, Reading>();
  for (const r of readings) {
    const prev = byRef.get(r.ref);
    if (!prev) {
      byRef.set(r.ref, r);
      continue;
    }
    if (
      prev.conflict || prev.usedPercent !== r.usedPercent ||
      prev.resetsAt !== r.resetsAt || prev.measuredAt !== r.measuredAt ||
      prev.stale !== r.stale || prev.account !== r.account
    ) {
      byRef.set(r.ref, {
        ...prev,
        stale: true,
        conflict: true,
        problem: "okno powtórzone w migawce ze sprzecznymi wartościami",
      });
    }
  }
  return [...byRef.values()];
}

/**
 * Migawka obcięta limitem rekordów nie jest wiarygodna: pominięty wpis mógł
 * przeczyć temu, który przeczytaliśmy. Wszystkie jej odczyty są niewiarygodne
 * (LIMIT NIEZNANY, bez dopisywania do historii).
 */
function truncated(readings: Reading[], why: string): Reading[] {
  return readings.map((r) => ({
    ...r,
    stale: true,
    problem: `migawka obcięta (${why}), dane niewiarygodne`,
  }));
}

/** Okno z terminem resetu w przeszłości to stary odczyt, nie bieżący stan. */
function pastReset(r: Reading, now: number): Reading {
  return r.resetsAt !== null && r.resetsAt <= now
    ? { ...r, stale: true, problem: r.problem ?? "termin resetu w przeszłości" }
    : r;
}

class DeadlineError extends Error {}

/** Czeka na wynik najwyżej `ms`; potem odrzuca (sam odczyt może trwać dalej). */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) {
    work.catch(() => {});
    return Promise.reject(new DeadlineError());
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError()), ms);
  });
  work.catch(() => {});
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export interface CacheDeps {
  /** Odczyt pliku; domyślnie z limitem {@link MAX_BYTES}. */
  readTextFile?: (path: string) => Promise<string>;
  readDir?: (path: string) => AsyncIterable<{ name: string; isFile: boolean }>;
  /** Zegar limitu czasu pracy kolektora. */
  clock?: () => number;
}

const PROVIDER = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * Odczyt jednego pliku cache: stan, limity i znacznik konta (skrót odcisku
 * danych logowania, przestrzeni roboczej i adresu konta – samych pól nigdzie
 * nie zapisujemy).
 */
export function parseCacheFile(
  collector: string,
  provider: string,
  text: string,
  now: number,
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
  const status = known(PROVIDER_STATES, doc.status, "stan nieznany");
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
        known(UNAVAILABLE_REASONS, limits.unavailable.reason, "inny powód")
      })`,
    };
  }
  const measuredAt = time(limits.checkedAt);
  const auth = isObject(doc.auth) ? doc.auth : {};
  const who = [
    nonEmpty(limits.credentialFingerprint),
    nonEmpty(auth.workspaceId),
    nonEmpty(auth.email),
  ];
  const account = who.some((x) => x !== null)
    ? accountTag("cache", who)
    : undefined;
  const windows = Array.isArray(limits.windows) ? limits.windows : [];
  const readings: Reading[] = [];
  const names: string[] = [];
  for (const w of windows.slice(0, MAX_WINDOWS)) {
    if (!isObject(w) || typeof w.id !== "string" || !PROVIDER.test(w.id)) {
      continue;
    }
    names.push(w.id);
    const used = percent(w.usedPercent);
    if (used === null || measuredAt === null) continue;
    readings.push(pastReset({
      ref: `${collector}:${provider}/${w.id}`,
      usedPercent: used,
      resetsAt: time(w.resetsAt),
      measuredAt,
      stale: false,
      ...(account ? { account } : {}),
    }, now));
  }
  const cut = windows.length > MAX_WINDOWS;
  const more = cut
    ? `, pominięto okien ponad ${MAX_WINDOWS} (dane niewiarygodne)`
    : "";
  const merged = mergeDuplicates(readings);
  return {
    readings: cut ? truncated(merged, `ponad ${MAX_WINDOWS} okien`) : merged,
    line: names.length
      ? `${provider}: ${status}, okna: ${[...new Set(names)].join(", ")}${more}`
      : `${provider}: ${status}, brak okien limitów`,
  };
}

export async function collectCache(
  c: CacheCollector,
  now: number,
  deps: CacheDeps = {},
): Promise<CollectorResult> {
  const readText = deps.readTextFile ??
    ((path: string) => readBounded(path, MAX_BYTES));
  const readDir = deps.readDir ?? Deno.readDir;
  const clock = deps.clock ?? Date.now;
  const deadline = clock() + CACHE_TIME_MS;
  const result: CollectorResult = {
    name: c.name,
    readings: [],
    discovered: [],
  };
  const providers: string[] = [];
  let entries = 0;
  try {
    for await (const entry of readDir(c.dir)) {
      // Limit wpisów katalogu (także nie-plików), żeby nie przeglądać bez końca.
      if (++entries > MAX_FILES * 10) break;
      const match = /^(.+)\.json$/.exec(entry.name);
      if (entry.isFile && match && PROVIDER.test(match[1])) {
        providers.push(match[1]);
      }
    }
  } catch (error) {
    result.error = `nie można odczytać katalogu cache (${
      error instanceof Deno.errors.NotFound
        ? "brak katalogu"
        : error instanceof Deno.errors.PermissionDenied
        ? "brak uprawnień"
        : "błąd odczytu"
    })`;
    return result;
  }
  providers.sort();
  if (providers.length > MAX_FILES) {
    result.error =
      `za dużo plików w katalogu cache (${providers.length}); czytam pierwsze ${MAX_FILES}`;
    providers.length = MAX_FILES;
  }
  const overtime = `przekroczony czas pracy kolektora (${
    CACHE_TIME_MS / 1000
  } s); pominięto część plików`;
  for (const provider of providers) {
    if (clock() > deadline) {
      result.error = overtime;
      break;
    }
    let text: string;
    try {
      text = await withDeadline(
        readText(`${c.dir}/${provider}.json`),
        deadline - clock(),
      );
      if (text.length > MAX_BYTES) throw new CollectorError("za duży plik");
    } catch (error) {
      if (error instanceof DeadlineError || clock() > deadline) {
        result.error = overtime;
        break;
      }
      result.discovered.push(
        `${provider}: ${
          error instanceof CollectorError ? "plik za duży" : "plik nieczytelny"
        }`,
      );
      continue;
    }
    // Limit obowiązuje także pojedynczy odczyt: wynik spóźnionego odrzucamy.
    if (clock() > deadline) {
      result.discovered.push(
        `${provider}: odczyt po limicie czasu (pominięty)`,
      );
      result.error = overtime;
      break;
    }
    const parsed = parseCacheFile(c.name, provider, text, now);
    result.readings.push(...parsed.readings);
    result.discovered.push(parsed.line);
  }
  if (!providers.length) result.error = "katalog cache jest pusty";
  return result;
}

export interface UsageDeps {
  fetch?: typeof fetch;
  secret: SecretReader;
  /** Odczyt pliku logowania; domyślnie z limitem bajtów. */
  readTextFile?: (path: string) => Promise<string>;
  timeoutMs?: number;
}

/**
 * Migawka usługi zużycia w wersji 1. Usługa nie podaje konta dostawcy, więc
 * `account` to znacznik tego, czym ją pytamy (adres i login).
 */
export function parseUsageSnapshot(
  collector: string,
  doc: unknown,
  now: number,
  account?: string,
): { readings: Reading[]; discovered: string[] } {
  if (!isObject(doc) || doc.version !== 1 || !Array.isArray(doc.meters)) {
    throw new CollectorError("nieznany format migawki (oczekiwano version 1)");
  }
  const readings: Reading[] = [];
  const discovered: string[] = [];
  let cut = doc.meters.length > MAX_METERS
    ? `ponad ${MAX_METERS} mierników`
    : undefined;
  if (cut) {
    discovered.push(
      `pominięto mierników ponad ${MAX_METERS} (dane niewiarygodne)`,
    );
  }
  for (const m of doc.meters.slice(0, MAX_METERS)) {
    if (!isObject(m) || typeof m.id !== "string" || !PROVIDER.test(m.id)) {
      continue;
    }
    const problem = m.error
      ? sourceProblem(m.error)
      : m.stale === true
      ? "źródło oznaczyło dane jako nieaktualne"
      : undefined;
    // Czas pomiaru to `updatedAt` miernika, nie chwila odpowiedzi HTTP.
    const measuredAt = time(m.updatedAt);
    const windows = Array.isArray(m.windows) ? m.windows : [];
    if (windows.length > MAX_WINDOWS) {
      cut ??= `ponad ${MAX_WINDOWS} okien miernika`;
    }
    const names: string[] = [];
    for (const w of windows.slice(0, MAX_WINDOWS)) {
      if (
        !isObject(w) || typeof w.label !== "string" || !PROVIDER.test(w.label)
      ) continue;
      names.push(w.label);
      const used = percent(w.usedPercent);
      if (used === null || measuredAt === null) continue;
      readings.push(pastReset({
        ref: `${collector}:${m.id}/${w.label}`,
        usedPercent: used,
        resetsAt: time(w.resetsAt),
        measuredAt,
        stale: problem !== undefined,
        ...(problem ? { problem } : {}),
        ...(account ? { account } : {}),
      }, now));
    }
    const kind = names.length
      ? `okna: ${[...new Set(names)].join(", ")}`
      : isObject(m.balance)
      ? "saldo (środki przedpłacone)"
      : "brak danych";
    const age = measuredAt === null
      ? ", bez czasu pomiaru"
      : `, pomiar ${Math.round((now - measuredAt) / 60_000)} min temu`;
    discovered.push(`${m.id}: ${kind}${age}${problem ? `; ${problem}` : ""}`);
  }
  const merged = mergeDuplicates(readings);
  return { readings: cut ? truncated(merged, cut) : merged, discovered };
}

/** Komunikat błędu kolektora usage: nigdy tekst odpowiedzi ani wyjątku. */
function usageError(error: unknown): string {
  if (error instanceof CollectorError) return error.message;
  if (error instanceof DOMException) {
    return error.name === "TimeoutError" || error.name === "AbortError"
      ? "przekroczony czas odpowiedzi usługi"
      : "błąd odczytu usługi";
  }
  if (error instanceof SyntaxError) return "nieczytelna odpowiedź usługi";
  if (error instanceof TypeError) return "brak połączenia z usługą";
  return "błąd odczytu usługi";
}

async function credentials(
  c: UsageCollector,
  deps: UsageDeps,
): Promise<[string, string]> {
  if (c.auth.type === "flota") {
    try {
      return [
        await deps.secret(c.auth.loginKey),
        await deps.secret(c.auth.passwordKey),
      ];
    } catch {
      throw new CollectorError("brak danych logowania w config.toml Floty");
    }
  }
  let doc: unknown;
  try {
    const read = deps.readTextFile ??
      ((path: string) => readBounded(path, MAX_LOGIN_BYTES));
    doc = JSON.parse(await read(c.auth.path));
  } catch {
    throw new CollectorError("plik logowania nieczytelny");
  }
  if (
    !isObject(doc) || typeof doc.username !== "string" ||
    typeof doc.password !== "string" || !doc.username || !doc.password
  ) {
    throw new CollectorError("plik logowania bez pól username i password");
  }
  return [doc.username, doc.password];
}

export async function collectUsage(
  c: UsageCollector,
  now: number,
  deps: UsageDeps,
): Promise<CollectorResult> {
  const result: CollectorResult = {
    name: c.name,
    readings: [],
    discovered: [],
  };
  try {
    const [login, password] = await credentials(c, deps);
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
      throw new CollectorError(`HTTP ${response.status}`);
    }
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_BYTES) {
      await response.body?.cancel();
      throw new CollectorError(`za duża odpowiedź (ponad ${MAX_BYTES} B)`);
    }
    const text = response.body
      ? await readStream(response.body, MAX_BYTES)
      : "";
    // Znacznik konta: znormalizowany adres, źródło danych logowania i login
    // (hasło nie wchodzi do skrótu).
    const account = accountTag("usage", [
      requestKey(c.url),
      c.auth.type === "flota"
        ? `flota:${c.auth.loginKey}`
        : `plik:${c.auth.path}`,
      login,
    ]);
    const parsed = parseUsageSnapshot(c.name, JSON.parse(text), now, account);
    result.readings = parsed.readings;
    result.discovered = parsed.discovered;
  } catch (error) {
    result.error = usageError(error);
  }
  return result;
}

/** host:port do uprawnień sieciowych usługi. */
export function usageEndpoint(c: UsageCollector): string {
  const url = new URL(c.url);
  return `${url.hostname}:${url.port || "443"}`;
}
