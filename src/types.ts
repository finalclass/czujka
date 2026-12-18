/** Wspólne typy demona. Źródła i filtry znają tylko te kontrakty. */

/** Jeden nowy element ze źródła, np. mail. Wszystkie pola są niezaufane. */
export interface Item {
  /** Stabilne odniesienie w obrębie źródła, np. `UID 123`. */
  ref: string;
  /** Krótkie pola pokazywane botowi, np. od, temat. */
  fields: Record<string, string>;
  /** Treść do filtrów; nigdy nie trafia do bota ani do stanu. */
  text: string;
  /** Treść niepełna (ucięta przy pobieraniu albo dekodowaniu). */
  incomplete?: boolean;
  /** Elementu nie udało się odczytać; idzie do bota bez oceny filtrów. */
  problem?: string;
  /**
   * Termin ważności tego elementu (ms od epoki), gdy źródło ma
   * {@link Source.separate}: niedoręczone do tej chwili jest porzucane.
   */
  expires?: number;
  /**
   * Dane do {@link Source.revalidate} tuż przed wysyłką (zapisywane w kolejce;
   * bez sekretów).
   */
  check?: string;
  /**
   * Część danych ponownej oceny, która wyznacza ID dostawy (treść zgłoszenia
   * bez wartości surowych, które zmieniają się przy każdym odczycie). Brak –
   * ID liczone z całego `check`.
   */
  checkId?: string;
  /**
   * Wersja zgłoszenia zapisana w kursorze źródła (rosnąca w obrębie okna):
   * trafia do wpisu kolejki i do {@link Source.withdraw}. Nie wpływa na ID
   * dostawy.
   */
  version?: number;
}

/** Pochodzenie elementów: osobne wartości, każda z własnym limitem długości. */
export interface Origin {
  /** Rodzaj źródła, np. `poczta`. */
  kind: string;
  parts: OriginPart[];
}

export interface OriginPart {
  name: string;
  value: string;
  /** Najwyżej tyle znaków (skrócenie z wielokropkiem); brak = zawsze w całości. */
  limit?: number;
}

export interface PollResult {
  items: Item[];
  /** Kursor po przetworzeniu `items`; zapisywany dopiero po ocenie wszystkich. */
  cursor: unknown;
  /** Zdarzenia warte wybudzenia także bez pasujących elementów. */
  notes: string[];
  /**
   * Uwagi dołączane tylko do wybudzenia z pasującymi elementami (same nie
   * budzą), np. że elementy przychodzą porcjami.
   */
  info?: string[];
  /** Czy źródło ma jeszcze kolejne elementy ponad limit. */
  more: boolean;
  /** Skąd są elementy, np. konto, UIDVALIDITY, folder (bez sekretów). */
  origin?: Origin;
  /** Przebieg przerwany w połowie: `items` i `cursor` obejmują ukończoną część. */
  error?: string;
  /**
   * Kursor sprzed `items`, gdy źródło ustaliło w tym przebiegu nowy punkt
   * (punkt startowy, początek nadrabiania) razem z jego notatkami. Demon zapisuje
   * go także wtedy, gdy wynik odrzuca: ponowiony przebieg nie przesuwa punktu.
   */
  base?: unknown;
  /** Nagłówek listy w wybudzeniu (domyślnie „Nowe elementy”). */
  heading?: string;
  /**
   * Termin ważności wybudzenia (ms od epoki): niedoręczone do tej chwili jest
   * porzucane, bo jego treść przestała być prawdziwa (np. sygnał limitów).
   */
  expires?: number;
}

/** Źródło o własnych terminach zamiast `co`/`o`. Kursor to pierwsza
 * nieprzetworzona chwila (ms), także przy pierwszym wczytaniu w ciszy. */
export interface EventCalendar {
  plan: string;
  zone: string;
  /** Najbliższe zdarzenie od `from` włącznie. */
  next(from: number): { at: number; expires: number; item: Item };
}

export interface Source {
  readonly calendar?: EventCalendar;
  /** Opis do logu i statusu, bez sekretów, np. `poczta: konto x, folder INBOX`. */
  readonly description: string;
  /**
   * Nowe elementy po kursorze. Kursor należy do źródła: źródło samo wykrywa,
   * że nie pasuje (inna skrzynka, przerwana ciągłość), i wtedy dodaje notatkę.
   */
  poll(cursor: unknown, limit: number): Promise<PollResult>;
  /** Ostatnie elementy, tylko do `czujka test`; nie zmienia stanu. */
  recent(count: number): Promise<Item[]>;
  /** Pary host:port, z którymi źródło się łączy (do uprawnień usługi). */
  endpoints(): Promise<string[]>;
  /**
   * Pierwszy przebieg tylko ustala punkt startowy „od teraz” (poczta, Zulip,
   * Forgejo).
   * Nowa czujka z harmonogramem robi go od razu; inne źródła czekają do
   * pierwszego terminu.
   */
  readonly startsNow?: boolean;
  /**
   * Ustalenie punktu w ciszy dla źródła, które nie zaczyna „od teraz” (plik):
   * sprawdza dostęp i zwraca kursor, który niczego nie uznaje za zgłoszone –
   * pierwszy przebieg po ciszy zgłosi cały bieżący stan. Błąd jak w `poll`.
   */
  establish?(): Promise<unknown>;
  /** Katalogi czytane poza katalogiem botów (do uprawnień usługi). */
  readPaths?(): string[];
  /** Dodatkowe linie do `czujka-botow status` (zdrowie, świeżość; bez sieci). */
  report?(): Promise<string[]>;
  /** Próba na sucho do `czujka-botow test`: elementy i linie oceny. */
  dryRun?(): Promise<{ items: Item[]; lines: string[] }>;
  /**
   * Każdy pasujący element to osobne wybudzenie z własnym terminem ważności
   * (`Item.expires`) i danymi do ponownej oceny (`Item.check`).
   */
  readonly separate?: boolean;
  /**
   * Ponowna ocena tuż przed wysyłką (także przy każdym ponowieniu): zwraca
   * powód wycofania, gdy treść przestała być prawdziwa, albo `null`.
   */
  revalidate?(check: string): Promise<string | null>;
  /**
   * Dostawa z danymi `check` i wersją `version` wycofana albo porzucona bez
   * doręczenia: zwraca kursor, w którym to zgłoszenie nie blokuje ponownego
   * (po upływie odstępu, także przy tym samym stanie). Kursor z inną wersją
   * zgłoszenia (np. nowszą, o tej samej treści) – bez zmian.
   */
  withdraw?(cursor: unknown, check: string, version?: number): unknown;
  /**
   * Źródło nie dopuszcza filtrów wywołujących model (np. `jev`): jego sygnały
   * nie mogą kosztować wywołań modeli.
   */
  readonly noModelFilters?: boolean;
}

export interface Verdict {
  pass: boolean;
  /** Krótki opis do wiadomości i logu, bez treści elementu. */
  label: string;
  /** Uwaga do wiadomości, gdy element przepuszczono bez pełnej oceny. */
  note?: string;
  /** Ocena opierała się na treści (nie tylko na nagłówkach). */
  usedText?: boolean;
  /** Filtr widział tylko część treści. */
  truncated?: boolean;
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
