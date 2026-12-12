/**
 * Stan demona w jednym pliku JSON, zapisywany atomowo i trwale (plik tymczasowy,
 * fsync, rename, fsync katalogu). Poprzednia dobra wersja zostaje jako
 * `stan.prev.json`; z niej demon wstaje, gdy bieżąca jest zła. Puls demona jest
 * w osobnym pliku `puls`, żeby nie przepisywać kursorów co minutę.
 *
 * Gdy oba pliki stanu są złe, najpierw trwale zapisuje się znacznik
 * odzyskiwania (`odzyskiwanie.json`, data początku nadrabiania), a dopiero potem
 * odkłada złe pliki. Znacznik zdejmuje demon, gdy każda czujka nadrobiła.
 */

/** Ile dni wstecz nadrabiać, gdy oba pliki stanu są nieczytelne. */
export const LOST_DAYS = 7;
const DAY_MS = 86_400_000;

export interface WatchState {
  /** Kursor źródła (sprawdza go samo źródło); `null` = brak punktu startowego. */
  cursor: unknown;
  lastRun?: string;
  lastWake?: string;
  /** Najbliższy przebieg (ms od epoki). */
  next: number;
  failures: number;
  error?: string;
  /**
   * Odcisk planu przebiegów (`Watch.plan`), wg którego liczono `next`. Brak w
   * stanie sprzed harmonogramów: demon uzupełnia go przy wczytaniu czujki.
   */
  plan?: string;
  /**
   * Początek przebiegu, od którego trwa seria porcji (czujka z harmonogramem):
   * po ostatniej porcji kolejny termin liczy się od tej chwili, więc termin,
   * który minął w trakcie serii, wykona się raz, zaraz po niej.
   */
  seriesStart?: number;
  /**
   * Wycofane albo porzucone sygnały tej czujki, jeszcze nienałożone na kursor
   * (nakłada je źródło przy najbliższym przebiegu, także gdy w chwili
   * porzucenia konfiguracja była zła). Zapisywane trwale razem z kolejką.
   */
  withdrawals?: Withdrawal[];
  /**
   * Doręczone sygnały zależne od stanu: ID z treści → ile razy doręczone
   * (najwyżej 100 ostatnich). Ta sama treść zgłoszona ponownie po doręczeniu
   * (np. zakresy A+B → A → A+B) dostaje ID z numerem kolejnym, więc odbiorca
   * nie weźmie jej za duplikat.
   */
  delivered?: [string, number][];
}

/** Wycofanie konkretnej wersji zgłoszenia (dane ponownej oceny i wersja). */
export interface Withdrawal {
  check: string;
  /** Wersja wpisu kolejki ({@link Delivery.version}); brak – stara dostawa. */
  version?: number;
}

export interface Delivery {
  /** Wyliczony z treści: powtórzony przebieg daje to samo ID. */
  id: string;
  watch: string;
  /** Już zredagowana treść wybudzenia. */
  text: string;
  created: number;
  attempts: number;
  next: number;
  error?: string;
  /**
   * Od kiedy (ms od epoki) wysyłkę wstrzymuje pytanie do użytkownika w wątku.
   * To nie awaria: nie liczy się do `attempts` i nie ma `error`.
   */
  awaitsAnswer?: number;
  /** Po tej chwili (ms od epoki) niedoręczone wybudzenie jest porzucane. */
  expires?: number;
  /** Dane do ponownej oceny przez źródło tuż przed każdą próbą wysyłki. */
  check?: string;
  /**
   * Wersja wpisu: rośnie przy każdym nowym zgłoszeniu, także gdy zastępuje
   * czekający wpis o tym samym `id` (ID dla odbiorcy się nie zmienia). Dla
   * źródeł z kursorem zgłoszeń to wersja zapisana w kursorze. Operacje
   * rozpoczęte dla jednej wersji nie dotykają innej; do wysyłki gotowa jest
   * tylko wersja trwale zapisana. Brak – wpis sprzed wersjonowania.
   */
  version?: number;
  /** ID z treści, gdy `id` ma numer kolejny (patrz `WatchState.delivered`). */
  base?: string;
}

export interface State {
  version: 1;
  watches: Record<string, WatchState>;
  deliveries: Delivery[];
  /** Błędy plików czujki.toml, klucz: katalog bota. */
  files: Record<string, string>;
  /** Błąd odczytu katalogu botów. */
  dirError?: string;
}

export function emptyState(): State {
  return { version: 1, watches: {}, deliveries: [], files: {} };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const isNumber = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const optString = (v: unknown) => v === undefined || typeof v === "string";

function validWatch(v: unknown): boolean {
  return isObject(v) && v.cursor !== undefined && isNumber(v.next) &&
    Number.isSafeInteger(v.failures) && optString(v.lastRun) &&
    optString(v.lastWake) && optString(v.error) && optString(v.plan) &&
    (v.seriesStart === undefined || isNumber(v.seriesStart)) &&
    (v.withdrawals === undefined ||
      (Array.isArray(v.withdrawals) &&
        v.withdrawals.every((w) =>
          isObject(w) && typeof w.check === "string" &&
          (w.version === undefined || isNumber(w.version))
        ))) &&
    (v.delivered === undefined ||
      (Array.isArray(v.delivered) &&
        v.delivered.every((e) =>
          Array.isArray(e) && e.length === 2 && typeof e[0] === "string" &&
          Number.isSafeInteger(e[1])
        )));
}

function validDelivery(v: unknown): boolean {
  return isObject(v) && typeof v.id === "string" &&
    typeof v.watch === "string" && typeof v.text === "string" &&
    isNumber(v.created) && Number.isSafeInteger(v.attempts) &&
    isNumber(v.next) && optString(v.error) && optString(v.check) &&
    (v.awaitsAnswer === undefined || isNumber(v.awaitsAnswer)) &&
    (v.expires === undefined || isNumber(v.expires)) &&
    (v.version === undefined || isNumber(v.version)) && optString(v.base);
}

/** Pełne sprawdzenie kształtu; rzuca przy pierwszej niezgodności. */
export function validateState(value: unknown): State {
  if (!isObject(value) || value.version !== 1) {
    throw new Error("nieznana wersja stanu");
  }
  const { watches, deliveries, files } = value;
  if (!isObject(watches) || !Object.values(watches).every(validWatch)) {
    throw new Error("zły kształt czujek");
  }
  if (!Array.isArray(deliveries) || !deliveries.every(validDelivery)) {
    throw new Error("zły kształt kolejki wybudzeń");
  }
  if (
    !isObject(files) ||
    !Object.values(files).every((e) => typeof e === "string")
  ) {
    throw new Error("zły kształt błędów plików");
  }
  if (!optString(value.dirError)) {
    throw new Error("zły kształt pól ogólnych");
  }
  return value as unknown as State;
}

const why = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export class StateStore {
  private queue: Promise<void> = Promise.resolve();
  /**
   * Odzyskiwanie, którego znacznika nie dało się zapisać: trzymane w pamięci,
   * a {@link save} najpierw ponawia zapis znacznika (stan nie trafi na dysk bez
   * trwałego znacznika).
   */
  private unsaved: string | undefined;

  constructor(
    readonly dir: string,
    private readonly log: (line: string) => void = (l) => console.error(l),
  ) {}

  get path(): string {
    return `${this.dir}/stan.json`;
  }

  get previous(): string {
    return `${this.dir}/stan.prev.json`;
  }

  get recoveryPath(): string {
    return `${this.dir}/odzyskiwanie.json`;
  }

  /**
   * Bieżący plik, a gdy zły – poprzedni. Gdy oba złe: trwale zapisuje znacznik
   * odzyskiwania (stałe {@link LOST_DAYS} dni wstecz; istniejący zostaje), potem
   * odkłada złe pliki na bok i zwraca pusty stan. Czujki nadrobią ten czas z
   * uwagą dla bota (patrz {@link recovery}). Nigdy cichy reset. Plik, którego
   * nie da się odczytać (np. brak praw, błąd we/wy), jest traktowany jak zły:
   * demon wstaje (z nadrabianiem), zamiast się zatrzymać.
   */
  async load(repair = true): Promise<State> {
    const problems: string[] = [];
    let missing = 0;
    for (const path of [this.path, this.previous]) {
      let text: string;
      try {
        text = await Deno.readTextFile(path);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          missing++;
          continue;
        }
        problems.push(`nieczytelny plik stanu ${path}: ${why(error)}`);
        continue;
      }
      try {
        const state = validateState(JSON.parse(text));
        if (problems.length) {
          this.log(`czujka: ${problems.join("; ")}; użyto ${path}`);
        }
        return state;
      } catch (error) {
        problems.push(
          `zły plik stanu ${path}: ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
    }
    if (missing === 2) return emptyState();
    if (!repair) throw new Error(problems.join("; "));
    // Znacznik przed odłożeniem plików: przerwa w tym miejscu nie gubi nadrabiania.
    // Data uzyskana po błędzie odczytu znacznika (`unsaved`) nie jest trwała.
    const known = await this.recovery();
    if (known === undefined || this.unsaved) {
      const since = known ??
        new Date(Date.now() - LOST_DAYS * DAY_MS).toISOString();
      try {
        await this.secureRecovery(since);
      } catch (error) {
        // Złe pliki zostają na miejscu: następny start znów wykryje utratę.
        this.unsaved = since;
        this.log(
          `czujka: ${
            problems.join("; ")
          }; nie zapisano znacznika ${this.recoveryPath} (${
            why(error)
          }); nadrabianie ${LOST_DAYS} dni, stan nie będzie zapisywany do skutku`,
        );
        return emptyState();
      }
    }
    const suffix = `zepsuty-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    for (const path of [this.path, this.previous]) {
      try {
        await Deno.rename(path, `${path}.${suffix}`);
      } catch (error) {
        // Znacznik już trwały: plik, którego nie da się odłożyć, zostaje.
        if (!(error instanceof Deno.errors.NotFound)) {
          this.log(`czujka: nie odłożono ${path}: ${why(error)}`);
        }
      }
    }
    try {
      await this.fsync(this.dir);
    } catch (error) {
      this.log(`czujka: fsync ${this.dir}: ${why(error)}`);
    }
    this.log(
      `czujka: ${
        problems.join("; ")
      }; pliki odłożone jako *.${suffix}, start od nowa z uwagą o przerwanej ciągłości`,
    );
    return emptyState();
  }

  /**
   * Trwające odzyskiwanie po utracie stanu: od kiedy czujki mają nadrabiać (ISO).
   * Nieczytelny znacznik (zły JSON, brak praw, błąd we/wy) = odzyskiwanie od
   * {@link LOST_DAYS} dni wstecz (w razie wątpliwości nadrabiamy); taka data nie
   * jest trwała, więc {@link save} najpierw zapisze znacznik.
   */
  async recovery(): Promise<string | undefined> {
    let text = "";
    try {
      text = await Deno.readTextFile(this.recoveryPath);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return this.unsaved;
      this.log(`czujka: odczyt ${this.recoveryPath}: ${why(error)}`);
    }
    try {
      const since = JSON.parse(text)?.since;
      if (typeof since === "string" && Number.isFinite(Date.parse(since))) {
        return new Date(Date.parse(since)).toISOString();
      }
    } catch {
      // niżej
    }
    this.log(
      `czujka: nieczytelny ${this.recoveryPath}; nadrabianie ${LOST_DAYS} dni`,
    );
    this.unsaved ??= new Date(Date.now() - LOST_DAYS * DAY_MS).toISOString();
    return this.unsaved;
  }

  /**
   * Zapewnia trwały znacznik: czytelny, poprawny znacznik zostaje (jego data
   * jest wcześniejsza), w przeciwnym razie zapis `since`.
   */
  private async secureRecovery(since: string): Promise<void> {
    try {
      const old = JSON.parse(await Deno.readTextFile(this.recoveryPath))?.since;
      if (typeof old === "string" && Number.isFinite(Date.parse(old))) {
        this.unsaved = undefined;
        return;
      }
    } catch {
      // brak albo nieczytelny: zapis niżej
    }
    await this.writeRecovery(since);
    this.unsaved = undefined;
  }

  /** Koniec odzyskiwania: każda czujka nadrobiła, a jej stan jest trwale zapisany. */
  async finishRecovery(): Promise<void> {
    try {
      await Deno.remove(this.recoveryPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await this.fsync(this.dir);
    this.unsaved = undefined;
  }

  private writeRecovery(since: string): Promise<void> {
    return this.writeDurable(
      this.recoveryPath,
      JSON.stringify({ since }) + "\n",
    );
  }

  /** Plik tymczasowy, fsync, rename, fsync katalogu. */
  private async writeDurable(path: string, text: string): Promise<void> {
    await Deno.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    await Deno.writeTextFile(tmp, text, { mode: 0o600 });
    await this.fsync(tmp);
    await Deno.rename(tmp, path);
    await this.fsync(this.dir);
  }

  /**
   * Zapisy idą po kolei; każdy zapisuje cały stan naraz (treść ustalona w chwili
   * wywołania). Stan przechodzi przez ten sam walidator co przy odczycie, a do
   * `stan.prev.json` trafia tylko plik, który przeszedł walidację.
   */
  save(state: State): Promise<void> {
    const text = JSON.stringify(state, null, 2) + "\n";
    const run = this.queue.then(async () => {
      try {
        validateState(JSON.parse(text));
      } catch (error) {
        throw new Error(
          `stan nie przeszedł walidacji (${
            error instanceof Error ? error.message : error
          }); nie zapisano`,
        );
      }
      if (this.unsaved) await this.secureRecovery(this.unsaved);
      await Deno.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.tmp`;
      await Deno.writeTextFile(tmp, text, { mode: 0o600 });
      await this.fsync(tmp);
      if (await this.valid(this.path)) {
        await Deno.rename(this.path, this.previous);
      }
      await Deno.rename(tmp, this.path);
      await this.fsync(this.dir);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Puls demona w osobnym pliku (nie przepisuje stanu z kursorami). */
  async beat(at: string): Promise<void> {
    await Deno.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.beatPath}.tmp`;
    await Deno.writeTextFile(tmp, at + "\n", { mode: 0o600 });
    await Deno.rename(tmp, this.beatPath);
  }

  async lastBeat(): Promise<string | undefined> {
    try {
      return (await Deno.readTextFile(this.beatPath)).trim() || undefined;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
  }

  get beatPath(): string {
    return `${this.dir}/puls`;
  }

  private async valid(path: string): Promise<boolean> {
    try {
      validateState(JSON.parse(await Deno.readTextFile(path)));
      return true;
    } catch {
      return false;
    }
  }

  /** Wymusza zapis na dysk pliku albo katalogu (wpisów po rename). */
  protected async fsync(path: string): Promise<void> {
    const file = await Deno.open(path);
    try {
      await file.sync();
    } finally {
      file.close();
    }
  }
}
