import { ConfigError } from "./types.ts";

/** Odrzuca nieznane pola tabeli (literówki w czujki.toml mają być widoczne). */
export function onlyKeys(
  raw: Record<string, unknown>,
  allowed: string[],
  where: string,
): void {
  for (const key of Object.keys(raw)) {
    if (key !== "typ" && !allowed.includes(key)) {
      throw new ConfigError(`${where}: nieznane pole ${key}`);
    }
  }
}
