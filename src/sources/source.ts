/** Rejestr typów źródeł. Nowy typ = nowa pozycja w SOURCES. */
import { ConfigError, type SecretReader, type Source } from "../types.ts";
import { FileSource, parseFileConfig } from "./file.ts";
import {
  type Connect,
  mailSecretKeys,
  MailSource,
  parseMailConfig,
} from "./mail.ts";

export interface SourceDeps {
  secret: SecretReader;
  connect?: Connect;
  /** Katalog bota (źródło `plik` czyta tylko w nim). */
  botDir?: string;
}

export interface BuiltSource {
  source: Source;
  /** Klucze config.toml Floty, których źródło potrzebuje (do `czujka sprawdz`). */
  secretKeys: string[];
}

const SOURCES: Record<
  string,
  (raw: Record<string, unknown>, deps: SourceDeps) => BuiltSource
> = {
  poczta: (raw, deps) => {
    const config = parseMailConfig(raw);
    return {
      source: new MailSource(config, deps.secret, deps.connect),
      secretKeys: mailSecretKeys(config),
    };
  },
  plik: (raw, deps) => {
    const config = parseFileConfig(raw);
    if (!deps.botDir) {
      throw new ConfigError("zrodlo plik: nieznany katalog bota");
    }
    return { source: new FileSource(config, deps.botDir), secretKeys: [] };
  },
};

export function buildSource(raw: unknown, deps: SourceDeps): BuiltSource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("brak tabeli [czujka.zrodlo]");
  }
  const record = raw as Record<string, unknown>;
  const factory = SOURCES[String(record.typ)];
  if (!factory) {
    throw new ConfigError(
      `zrodlo: nieznany typ ${JSON.stringify(record.typ)} (dostępne: ${
        Object.keys(SOURCES).join(", ")
      })`,
    );
  }
  return factory(record, deps);
}
