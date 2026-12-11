/** Rejestr typów filtrów i łańcuch filtrów (zawsze AND, najtańsze pierwsze). */
import {
  ConfigError,
  type Filter,
  type FilterDeps,
  type Item,
  type Verdict,
} from "../types.ts";
import { parseKeywordFilter } from "./keywords.ts";
import { parseJevFilter } from "./jev.ts";

type Factory = (raw: Record<string, unknown>, deps: FilterDeps) => Filter;

/** Nowy typ filtra = nowa pozycja w tej tablicy. */
const FACTORIES: Record<string, Factory> = {
  slowa: (raw) => parseKeywordFilter(raw),
  jev: (raw, deps) => parseJevFilter(raw, deps),
};

export function buildFilter(raw: unknown, deps: FilterDeps): Filter {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("filtr: oczekiwano tabeli [[czujka.filtr]]");
  }
  const record = raw as Record<string, unknown>;
  const factory = FACTORIES[String(record.typ)];
  if (!factory) {
    throw new ConfigError(
      `filtr: nieznany typ ${JSON.stringify(record.typ)} (dostępne: ${
        Object.keys(FACTORIES).join(", ")
      })`,
    );
  }
  return factory(record, deps);
}

export interface ChainResult {
  pass: boolean;
  verdicts: Verdict[];
}

/** Sprawdza element kolejnymi filtrami; kończy na pierwszym, który go odrzuci. */
export async function runChain(
  filters: Filter[],
  item: Item,
): Promise<ChainResult> {
  const verdicts: Verdict[] = [];
  for (const filter of [...filters].sort((a, b) => a.cost - b.cost)) {
    const verdict = await filter.check(item);
    verdicts.push(verdict);
    if (!verdict.pass) return { pass: false, verdicts };
  }
  return { pass: true, verdicts };
}
