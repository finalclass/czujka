/** Rejestr typów źródeł. Nowy typ = nowa pozycja w SOURCES. */
import type { PauseWindow } from "../okna_ciszy.ts";
import { ConfigError, type SecretReader, type Source } from "../types.ts";
import { FileSource, parseFileConfig } from "./file.ts";
import {
  forgejoSecretKeys,
  ForgejoSource,
  parseForgejoConfig,
} from "./forgejo.ts";
import { limitsSecretKeys, LimitsSource, parseLimits } from "./limity.ts";
import { SabbathSource } from "./szabat.ts";
import { parseZulipConfig, zulipSecretKeys, ZulipSource } from "./zulip.ts";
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
  /** HTTP dla źródeł `zulip`, `forgejo` i `limity` (w testach atrapa). */
  fetch?: typeof fetch;
  now?: () => number;
  /** Strefa IANA czujki. */
  zone?: string;
  /** Katalog danych demona (źródło `limity` trzyma w nim historię próbek). */
  dataDir?: string;
  /** Identyfikator czujki `<bot>/<nazwa>`. */
  watchId?: string;
  /** Okna ciszy czujki (źródło `limity` liczy z nimi tempo i czas użyteczny). */
  pauses?: PauseWindow[];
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
  szabat: (raw, deps) => ({
    source: new SabbathSource(raw, deps.zone, deps.now),
    secretKeys: [],
  }),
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
  limity: (raw, deps) => {
    const config = parseLimits(raw);
    if (deps.pauses?.length) config.params.pauses = deps.pauses;
    return {
      source: new LimitsSource(config, {
        secret: deps.secret,
        fetch: deps.fetch,
        now: deps.now,
        dataDir: deps.dataDir,
        watchId: deps.watchId,
      }),
      secretKeys: limitsSecretKeys(config),
    };
  },
  zulip: (raw, deps) => {
    const config = parseZulipConfig(raw);
    return {
      source: new ZulipSource(config, deps.secret, deps.fetch, deps.now),
      secretKeys: zulipSecretKeys(config),
    };
  },
  forgejo: (raw, deps) => {
    const config = parseForgejoConfig(raw);
    return {
      source: new ForgejoSource(config, deps.secret, deps.fetch, deps.now),
      secretKeys: forgejoSecretKeys(config),
    };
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
