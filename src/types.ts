/** Wspólne typy demona. Źródła i filtry znają tylko te kontrakty. */

/** Jeden nowy element ze źródła, np. mail. Wszystkie pola są niezaufane. */
export interface Item {
  /** Stabilne odniesienie w obrębie źródła, np. `UID 123`. */
  ref: string;
  /** Krótkie pola pokazywane botowi, np. od, temat. */
  fields: Record<string, string>;
  /** Treść do filtrów; nigdy nie trafia do bota ani do stanu. */
  text: string;
}

export interface PollResult {
  items: Item[];
  /** Kursor po przetworzeniu `items`; zapisywany dopiero po ocenie wszystkich. */
  cursor: unknown;
  /** Zdarzenia warte wybudzenia także bez pasujących elementów. */
  notes: string[];
  /** Czy źródło ma jeszcze kolejne elementy ponad limit. */
  more: boolean;
}

export interface Source {
  /** Zmienia się, gdy zmienia się to, co źródło obserwuje (wtedy nowy punkt startowy). */
  readonly fingerprint: string;
  poll(cursor: unknown, limit: number): Promise<PollResult>;
  /** Ostatnie elementy, tylko do `czujka test`; nie zmienia stanu. */
  recent(count: number): Promise<Item[]>;
}

export interface Verdict {
  pass: boolean;
  /** Krótki opis do wiadomości i logu, bez treści elementu. */
  label: string;
  /** Filtr nie mógł ocenić elementu; element przechodzi dalej. */
  unavailable?: boolean;
}

export interface Filter {
  /** Tańsze filtry działają pierwsze. */
  readonly cost: number;
  check(item: Item): Promise<Verdict>;
}

/** Pobiera wartość z config.toml Floty. */
export type SecretReader = (key: string) => Promise<string>;

/** Zależności przekazywane filtrom (w testach atrapy). */
export interface FilterDeps {
  secret: SecretReader;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class ConfigError extends Error {}
