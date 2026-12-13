/**
 * Sekrety z config.toml Floty, czytane skryptem skilla `config` (`config.ts <klucz>`).
 * Wartość przychodzi przez stdout podprocesu; nigdy nie trafia do argumentów, logów ani stanu.
 */
import type { SecretReader } from "./types.ts";

const KEY = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/;
const known = new Set<string>();
/** Wartości z config.toml, które nie są tajne (patrz {@link publicValue}). */
const open = new Set<string>();

/**
 * Spłaszczenie tekstu do wiadomości: znaki sterujące, formatujące i «» → odstęp,
 * ciągi odstępów → jeden. Sekrety maskuje się także w tej postaci.
 */
export function flatten(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}«»]+/gu, " ").replace(/\s+/g, " ").trim();
}

/**
 * Zastępuje znane wartości sekretów gwiazdkami, także ich spłaszczone warianty
 * (np. sekret z odstępem zapisany w polu z tabulatorem). Używać przed każdym
 * logiem i zapisem błędu.
 */
export function redact(text: string): string {
  let out = text;
  for (const value of known) {
    if (open.has(value)) continue;
    for (const variant of new Set([value, flatten(value)])) {
      if (variant.length >= 4) out = out.replaceAll(variant, "***");
    }
  }
  return out;
}

export function rememberSecret(value: string): void {
  if (value) known.add(value);
}

/**
 * Wartość przeczytana tą samą drogą co sekrety, ale jawna (np. adres serwera w
 * odnośnikach do zgłoszeń): nie jest maskowana.
 */
export function publicValue(value: string): void {
  open.add(value);
}

export function flotaSecrets(
  script: string,
  ttlMs = 5 * 60_000,
  now = () => Date.now(),
  timeoutMs = 15_000,
): SecretReader {
  const cache = new Map<string, { value: string; at: number }>();
  return async (key) => {
    if (!KEY.test(key)) {
      throw new Error(`Nieprawidłowy klucz config.toml: ${key}`);
    }
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    let output: Deno.CommandOutput;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      output = await new Deno.Command(script, {
        args: [key],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
        signal,
      }).output();
    } catch {
      throw new Error(
        signal.aborted
          ? `Przekroczono czas odczytu klucza ${key} z config.toml Floty.`
          : `Nie można uruchomić skryptu config.ts Floty (${script}).`,
      );
    }
    if (signal.aborted) {
      throw new Error(
        `Przekroczono czas odczytu klucza ${key} z config.toml Floty.`,
      );
    }
    // stderr celowo pomijamy; błąd mówi tylko o nazwie klucza.
    if (!output.success) {
      throw new Error(`Brak klucza ${key} w config.toml Floty.`);
    }
    const value = new TextDecoder().decode(output.stdout).replace(/\r?\n$/, "");
    if (!value) throw new Error(`Pusty klucz ${key} w config.toml Floty.`);
    rememberSecret(value);
    cache.set(key, { value, at: now() });
    return value;
  };
}
