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

/**
 * Sprawdza element kolejnymi filtrami; kończy na pierwszym, który go odrzuci.
 * W razie wątpliwości przepuszcza: lepiej zbędne wybudzenie niż przeoczony element.
 */
export async function runChain(
  filters: Filter[],
  item: Item,
): Promise<ChainResult> {
  if (item.problem) {
    return {
      pass: true,
      verdicts: [{
        pass: true,
        label: "nie udało się ocenić",
        note: `nie udało się ocenić (${item.problem}); sprawdź sam`,
      }],
    };
  }
  const verdicts: Verdict[] = [];
  for (const filter of [...filters].sort((a, b) => a.cost - b.cost)) {
    let verdict: Verdict;
    try {
      verdict = await filter.check(item);
    } catch {
      // Wyjątek kończy łańcuch: kolejny filtr nie może po cichu odrzucić maila.
      verdicts.push({
        pass: true,
        label: "błąd filtra",
        note: "nie udało się ocenić (błąd filtra); sprawdź sam",
      });
      return { pass: true, verdicts: withIncomplete(item, verdicts) };
    }
    if (verdict.usedText && (item.incomplete || verdict.truncated)) {
      verdict = verdict.pass ? { ...verdict, note: INCOMPLETE } : {
        ...verdict,
        pass: true,
        label: `${verdict.label} → przepuszczony`,
        note: INCOMPLETE,
      };
    }
    verdicts.push(verdict);
    if (!verdict.pass) return { pass: false, verdicts };
  }
  return { pass: true, verdicts: withIncomplete(item, verdicts) };
}

const INCOMPLETE = "treść niepełna, filtr mógł się pomylić; sprawdź sam";

/** Przepuszczony mail z niepełną treścią zawsze ma o tym uwagę (każda ścieżka). */
function withIncomplete(item: Item, verdicts: Verdict[]): Verdict[] {
  if (!item.incomplete || verdicts.some((v) => v.note === INCOMPLETE)) {
    return verdicts;
  }
  return [...verdicts, {
    pass: true,
    label: "treść niepełna",
    note: "treść niepełna (duży mail); sprawdź sam",
  }];
}
