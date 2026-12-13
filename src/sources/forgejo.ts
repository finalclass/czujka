/**
 * Źródło `forgejo`: nowe zgłoszenia w repozytorium, opcjonalnie także zmiany
 * otwartych zgłoszeń. Tylko odczyt (`GET /api/v1/repos/...`).
 *
 * Nowe: kursorem jest najwyższy widziany numer zgłoszenia (numery rosną i nie
 * wracają). Zmiany (`zmiany = true`): kursor trzyma odcisk tytułu i opisu
 * każdego otwartego zgłoszenia oraz chwilę ostatniego odczytu wg zegara
 * serwera; komentarze i wznowienia są czytane od tej chwili z zakładką, a
 * widziane już wpisy odsiewa lista `seen`.
 */
import { digest } from "../hash.ts";
import { publicValue, redact, rememberSecret } from "../secrets.ts";
import {
  ConfigError,
  type Item,
  type Origin,
  type PollResult,
  type SecretReader,
  type Source,
} from "../types.ts";
import { onlyKeys } from "../validate.ts";

export interface ForgejoConfig {
  /** Przedrostek kluczy w config.toml Floty: `.url`, `.token`. */
  konto: string;
  /** `właściciel/nazwa`. */
  repo: string;
  /** Także wznowienia, zmiany treści i nowe komentarze otwartych zgłoszeń. */
  zmiany: boolean;
  /** Loginy (małymi literami), których zgłoszenia i komentarze nie budzą. */
  pomin_autorow: string[];
  /** Początki ostatniej linii treści wpisów zrobionych przez bota. */
  pomin_znaczniki: string[];
  /** Nie zgłaszaj nowych zgłoszeń, które w chwili odczytu są już zamknięte. */
  pomin_zamkniete: boolean;
  start_numer?: number;
}

interface Changes {
  /** Otwarte zgłoszenia: numer → odcisk tytułu i opisu. */
  open: Record<string, string>;
  /** Chwila ostatniego odczytu wg zegara serwera (ms od epoki). */
  since: number;
  /** Widziane wpisy z zakładki przed `since` (komentarze i wznowienia). */
  seen: string[];
  /**
   * Zgłoszenia odczytane jako nowe od ostatniego odczytu zmian → chwila tego
   * odczytu (wcześniejsze wpisy bot zobaczy razem z nowym zgłoszeniem) albo 0,
   * gdy zgłoszenie pominięto i bot o nim nie wie.
   */
  fresh: Record<string, number>;
}

export interface ForgejoCursor {
  /** Skrót serwera i repozytorium (po jego stałym id). */
  ident: string;
  lastNumber: number;
  checked: string;
  notes?: string[];
  /** Punkt ustalony w odrzuconym przebiegu (`start_numer` go jeszcze cofa). */
  unconfirmed?: true;
  changes?: Changes;
}

const TIMEOUT_MS = 60_000;
const PAGE = 50;
/** Zapora przed serwerem, który zwraca strony bez końca. */
const MAX_PAGES = 400;
/** Tyle razy lista czytana jest od nowa, gdy zmieniła się między stronami. */
const LIST_TRIES = 4;
/** Zakładka odczytu zmian: wpis zapisany z opóźnieniem nie może zginąć. */
export const OVERLAP_MS = 120_000;
const DAY_MS = 86_400_000;
const ORIGIN_LIMIT = 120;
const KEY = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

function strings(value: unknown, name: string): string[] {
  const list = value ?? [];
  if (
    !Array.isArray(list) || list.length > 100 ||
    list.some((v) => typeof v !== "string" || !v.trim() || v.length > 200)
  ) {
    throw new ConfigError(`zrodlo.${name}: lista niepustych napisów`);
  }
  return list.map((v: string) => v.trim());
}

function flag(value: unknown, name: string): boolean {
  if (value !== undefined && typeof value !== "boolean") {
    throw new ConfigError(`zrodlo.${name}: true albo false`);
  }
  return value === true;
}

export function parseForgejoConfig(
  raw: Record<string, unknown>,
): ForgejoConfig {
  onlyKeys(raw, [
    "konto",
    "repo",
    "zmiany",
    "pomin_autorow",
    "pomin_znaczniki",
    "pomin_zamkniete",
    "start_numer",
  ], "zrodlo forgejo");
  const konto = raw.konto;
  if (typeof konto !== "string" || !KEY.test(konto)) {
    throw new ConfigError(
      "zrodlo.konto: podaj klucz konta z config.toml Floty, np. przyklad.git",
    );
  }
  const repo = raw.repo;
  if (
    typeof repo !== "string" || repo.length > 200 || !REPO.test(repo) ||
    /\/\.{1,2}$/.test(repo)
  ) {
    throw new ConfigError("zrodlo.repo: właściciel/nazwa");
  }
  const start = raw.start_numer;
  if (
    start !== undefined &&
    (!Number.isSafeInteger(start) || (start as number) < 0)
  ) {
    throw new ConfigError("zrodlo.start_numer: liczba całkowita ≥ 0");
  }
  return {
    konto,
    repo,
    zmiany: flag(raw.zmiany, "zmiany"),
    pomin_autorow: strings(raw.pomin_autorow, "pomin_autorow").map((v) =>
      v.toLowerCase()
    ),
    pomin_znaczniki: strings(raw.pomin_znaczniki, "pomin_znaczniki"),
    pomin_zamkniete: flag(raw.pomin_zamkniete, "pomin_zamkniete"),
    start_numer: start as number | undefined,
  };
}

export function forgejoSecretKeys(config: ForgejoConfig): string[] {
  return ["url", "token"].map((k) => `${config.konto}.${k}`);
}

/** Adres serwera: tylko https, bez ścieżki i danych logowania. */
function normalizeUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("adres serwera Forgejo (url) jest nieprawidłowy");
  }
  if (url.protocol !== "https:") {
    throw new Error("adres serwera Forgejo musi zaczynać się od https://");
  }
  if (
    url.username || url.password || url.search || url.hash ||
    url.pathname.replace(/\/$/, "")
  ) {
    throw new Error(
      "adres serwera Forgejo bez ścieżki i danych logowania, np. https://git.example.com",
    );
  }
  return new URL(url.origin);
}

interface Issue {
  number: number;
  title: string;
  body: string;
  login: string;
  name: string;
  closed: boolean;
  labels: string[];
  created: number;
  updated: number;
}

/** Komentarz albo zdarzenie osi czasu zgłoszenia. */
interface Entry {
  key: string;
  /** Numer zgłoszenia; `null` = wpis w PR-ze albo bez zgłoszenia. */
  issue: number | null;
  login: string;
  body: string;
  updated: number;
}

type Row = Record<string, unknown>;
const text = (v: unknown) => typeof v === "string" ? v : "";
const login = (v: unknown) => text((v as Row | null | undefined)?.login).trim();

/** Chwila wymagana w odpowiedzi; jej brak to błąd, nie ciche pominięcie. */
function moment(value: unknown, what: string): number {
  const ms = Date.parse(text(value));
  if (!Number.isFinite(ms)) {
    throw new Error(`Forgejo: ${what} bez poprawnej daty w odpowiedzi`);
  }
  return ms;
}

/** Zgłoszenie z listy albo `null` dla PR-a. */
function parseIssue(r: Row): Issue | null {
  if (r.pull_request) return null;
  if (!Number.isSafeInteger(r.number) || (r.number as number) <= 0) {
    throw new Error("Forgejo: zgłoszenie bez numeru w odpowiedzi");
  }
  return {
    number: r.number as number,
    title: text(r.title),
    body: text(r.body),
    login: login(r.user),
    name: text((r.user as Row | null | undefined)?.full_name).trim(),
    closed: r.state === "closed",
    labels: Array.isArray(r.labels)
      ? r.labels.map((l) => text((l as Row | null)?.name)).filter(Boolean)
      : [],
    created: moment(r.created_at, "zgłoszenie"),
    updated: moment(r.updated_at, "zgłoszenie"),
  };
}

function parseComment(r: Row): Entry {
  if (!Number.isSafeInteger(r.id)) {
    throw new Error("Forgejo: komentarz bez id w odpowiedzi");
  }
  const updated = moment(r.updated_at, "komentarz");
  const number = r.pull_request_url
    ? undefined
    : /\/issues\/(\d+)$/.exec(text(r.issue_url))?.[1];
  return {
    // Edycja komentarza to nowy klucz: zmieniona treść też jest zmianą.
    key: `k${r.id}:${updated}`,
    issue: number === undefined ? null : Number(number),
    login: login(r.user),
    body: text(r.body),
    updated,
  };
}

const isObject = (v: unknown): v is Row =>
  !!v && typeof v === "object" && !Array.isArray(v);

function asChanges(v: unknown): Changes | undefined {
  return isObject(v) && isObject(v.open) &&
      Object.values(v.open).every((h) => typeof h === "string") &&
      Number.isSafeInteger(v.since) && Array.isArray(v.seen) &&
      v.seen.every((k) => typeof k === "string") && isObject(v.fresh) &&
      Object.values(v.fresh).every((t) => Number.isSafeInteger(t))
    ? v as unknown as Changes
    : undefined;
}

function asCursor(value: unknown): ForgejoCursor | undefined {
  const c = value as ForgejoCursor | undefined;
  return isObject(value) && c && typeof c.ident === "string" &&
      Number.isSafeInteger(c.lastNumber) && c.lastNumber >= 0 &&
      typeof c.checked === "string" &&
      (c.notes === undefined ||
        Array.isArray(c.notes) &&
          c.notes.every((s) => typeof s === "string")) &&
      (c.unconfirmed === undefined || c.unconfirmed === true) &&
      (c.changes === undefined || asChanges(c.changes))
    ? c
    : undefined;
}

function restoredSince(value: unknown): number | undefined {
  const since = (value as { since?: unknown } | undefined)?.since;
  const ms = typeof since === "string" ? Date.parse(since) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

const iso = (ms: number) => new Date(ms).toISOString();
/** Forgejo przyjmuje daty bez ułamków sekundy. */
const isoSeconds = (ms: number) => iso(ms).replace(/\.\d+Z$/, "Z");
const fingerprint = (i: Issue) => digest(JSON.stringify([i.title, i.body]));

interface Server {
  site: URL;
  token: string;
  ident: string;
}

interface Reply {
  body: unknown;
  total: number | undefined;
  /** Zegar serwera w chwili odpowiedzi (ms; pełne sekundy). */
  date: number;
}

interface Listing<T> {
  rows: T[];
  /** Zegar serwera przy pierwszej stronie. */
  date: number;
}

export class ForgejoSource implements Source {
  readonly description: string;

  /** Jak w Zulipie: bez `start_numer` pierwszy przebieg ustala „od teraz”. */
  get startsNow(): boolean {
    return this.config.start_numer === undefined;
  }

  constructor(
    private readonly config: ForgejoConfig,
    private readonly secret: SecretReader,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.description = `forgejo: konto ${config.konto}, repo ${config.repo}, ${
      config.zmiany ? "nowe i zmienione zgłoszenia" : "nowe zgłoszenia"
    }`;
  }

  private async site(): Promise<URL> {
    const raw = await this.secret(`${this.config.konto}.url`);
    const url = normalizeUrl(raw);
    // Adres nie jest tajny, a bez niego odnośniki do zgłoszeń są bezużyteczne.
    publicValue(raw);
    return url;
  }

  async endpoints(): Promise<string[]> {
    const site = await this.site();
    return [`${site.hostname}:${site.port || "443"}`];
  }

  private origin(): Origin {
    return {
      kind: "forgejo",
      parts: [
        { name: "konto", value: this.config.konto, limit: ORIGIN_LIMIT },
        { name: "repo", value: this.config.repo, limit: ORIGIN_LIMIT },
      ],
    };
  }

  private async get(
    site: URL,
    token: string,
    path: string,
    params: Record<string, string> = {},
  ): Promise<Reply> {
    const url = new URL(`/api/v1/repos/${this.config.repo}${path}`, site);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let response: Response;
    let raw: string;
    try {
      response = await this.fetcher(url, {
        headers: {
          authorization: `token ${token}`,
          accept: "application/json",
          "user-agent": "czujka-botow",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      raw = await response.text();
    } catch (error) {
      throw new Error(
        `Forgejo: błąd połączenia: ${
          redact(error instanceof Error ? error.message : String(error))
            .slice(0, 200)
        }`,
      );
    }
    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new Error(
        "Forgejo przekierował zapytanie; klucza nie wysłano dalej (repozytorium przeniesione albo zły url)",
      );
    }
    if (response.status === 429) {
      throw new Error("Forgejo ograniczył liczbę zapytań (429); czujka ponowi");
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Forgejo odrzucił dostęp (${response.status}; sprawdź token i jego uprawnienia)`,
      );
    }
    if (response.status === 404) {
      throw new Error(
        "Forgejo: nie ma takiego repozytorium albo token go nie widzi (404)",
      );
    }
    if (!response.ok) {
      throw new Error(`Forgejo odpowiedział ${response.status}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Error("Forgejo: odpowiedź nie jest poprawnym JSON-em");
    }
    const total = response.headers.get("x-total-count");
    const date = Date.parse(response.headers.get("date") ?? "");
    return {
      body,
      total: total !== null && /^\d+$/.test(total) ? Number(total) : undefined,
      date: Number.isFinite(date) ? date : this.now(),
    };
  }

  private async server(): Promise<Server> {
    const k = this.config.konto;
    const site = await this.site();
    const token = (await this.secret(`${k}.token`)).trim();
    if (!token) throw new Error(`konto ${k}: brak token`);
    rememberSecret(token);
    const { body } = await this.get(site, token, "");
    if (!isObject(body) || !Number.isSafeInteger(body.id)) {
      throw new Error("Forgejo: nieoczekiwana odpowiedź o repozytorium");
    }
    if (body.has_issues === false) {
      throw new Error("Forgejo: w tym repozytorium zgłoszenia są wyłączone");
    }
    // Po id, nie po nazwie: przemianowanie repozytorium zachowuje ciągłość, a
    // usunięte i założone od nowa (numery od 1) daje nowy punkt startowy.
    return {
      site,
      token,
      ident: await digest(`${site.origin}\n${body.id}`),
    };
  }

  /**
   * Kolejne strony listy, aż `enough` uzna wiersze za wystarczające. Wiersz,
   * który zniknął w trakcie (zamknięte, usunięte zgłoszenie), przesuwa strony i
   * mógłby ukryć inny: gdy łączna liczba zmieni się między stronami, lista jest
   * czytana od nowa. Powtórzenia między stronami usuwa odbiorca (po numerze).
   */
  private async list<T>(
    server: Server,
    path: string,
    params: Record<string, string>,
    parse: (row: Row) => T,
    enough: (page: T[]) => boolean = () => false,
  ): Promise<Listing<T>> {
    for (let attempt = 0; attempt < LIST_TRIES; attempt++) {
      const rows: T[] = [];
      let date = 0;
      let total: number | undefined;
      for (let n = 1;; n++) {
        if (n > MAX_PAGES) {
          throw new Error("Forgejo: lista jest zbyt długa; nic nie pominięto");
        }
        const reply = await this.get(server.site, server.token, path, {
          ...params,
          limit: String(PAGE),
          page: String(n),
        });
        // Pusta strona to `[]` albo `null` (oś czasu).
        const body = reply.body ?? [];
        if (!Array.isArray(body) || !body.every(isObject)) {
          throw new Error("Forgejo: nieoczekiwana odpowiedź (nie lista)");
        }
        if (n === 1) {
          date = reply.date;
          total = reply.total;
        } else if (reply.total !== total) break;
        const page = body.map(parse);
        rows.push(...page);
        // Serwer może mieć mniejszy limit strony niż prosimy, więc krótka
        // strona jest końcem tylko wtedy, gdy zgadza się łączna liczba.
        if (
          !page.length || enough(page) ||
          (total !== undefined && rows.length >= total)
        ) return { rows, date };
      }
    }
    throw new Error(
      "Forgejo: lista zmieniała się w trakcie odczytu; czujka ponowi",
    );
  }

  /** Najnowsze zgłoszenia (malejąco), aż `enough`; bez PR-ów i powtórzeń. */
  private async newest(
    server: Server,
    enough: (issues: Issue[]) => boolean,
  ): Promise<Listing<Issue>> {
    const { rows, date } = await this.list(
      server,
      "/issues",
      { state: "all", type: "issues", sort: "newest" },
      parseIssue,
      (page) => enough(page.filter((i) => i !== null)),
    );
    return { rows: unique(rows), date };
  }

  private async openIssues(server: Server): Promise<Listing<Issue>> {
    const { rows, date } = await this.list(
      server,
      "/issues",
      { state: "open", type: "issues", sort: "newest" },
      parseIssue,
    );
    return { rows: unique(rows), date };
  }

  /** Wpis bota: znacznik na początku ostatniej niepustej linii albo autor. */
  private own(author: string, body: string): boolean {
    if (this.config.pomin_autorow.includes(author.toLowerCase())) return true;
    const last = body.trimEnd().split("\n").at(-1)!.trim();
    return this.config.pomin_znaczniki.some((m) => last.startsWith(m));
  }

  private wanted(issue: Issue): boolean {
    return !this.own(issue.login, issue.body) &&
      !(this.config.pomin_zamkniete && issue.closed);
  }

  private toItem(site: URL, issue: Issue, o: {
    ref?: string;
    reason?: string;
    text?: string[];
  } = {}): Item {
    const fields: Record<string, string> = {
      od: issue.name || issue.login,
      od_adres: issue.login,
      temat: issue.title,
      stan: issue.closed ? "zamknięte" : "otwarte",
      etykiety: issue.labels.join(", "),
      data: iso(issue.created),
      link: `${site.origin}/${this.config.repo}/issues/${issue.number}`,
    };
    if (o.reason) fields.powod = o.reason;
    return {
      ref: o.ref ?? `#${issue.number}`,
      fields,
      text: [issue.body, ...o.text ?? []].join("\n\n"),
    };
  }

  /** Stan wyjściowy zmian: wszystko, co otwarte teraz, uznane za znane. */
  private async baseline(server: Server, since?: number): Promise<Changes> {
    const { rows, date } = await this.openIssues(server);
    return {
      open: await fingerprints(rows),
      since: since ?? date,
      seen: [],
      fresh: {},
    };
  }

  /** Numer sprzed pierwszego zgłoszenia utworzonego od chwili `since`. */
  private async pointBefore(server: Server, since: number): Promise<number> {
    const { rows } = await this.newest(
      server,
      (page) => page.some((i) => i.created < since),
    );
    const older = rows.filter((i) => i.created < since);
    const newer = rows.filter((i) => i.created >= since);
    return newer.length
      ? Math.min(...newer.map((i) => i.number)) - 1
      : highest(older);
  }

  async poll(cursor: unknown, limit: number): Promise<PollResult> {
    const server = await this.server();
    const saved = asCursor(cursor);
    const same = saved?.ident === server.ident;
    const notes: string[] = [];
    const at = iso(this.now());
    const first = this.config.start_numer;
    const common = {
      origin: this.origin(),
      heading: this.config.zmiany
        ? "Nowe i zmienione zgłoszenia"
        : "Nowe zgłoszenia",
    };
    let start: number | undefined;
    let changes: Changes | undefined;
    let restarted = false;
    if (same) {
      start = saved.lastNumber;
      changes = saved.changes;
      notes.push(...saved.notes ?? []);
      if (saved.unconfirmed && first !== undefined && first < start) {
        start = first;
      }
    } else if (saved) {
      notes.push(
        "Czujka obserwuje teraz inny serwer albo repozytorium (zmiana w czujki.toml albo w koncie Floty, albo repozytorium założone od nowa). " +
          "Nowy punkt startowy: wcześniejsze zgłoszenia nie budzą; jeśli trzeba, sprawdź je ręcznie.",
      );
    } else if (cursor !== null && cursor !== undefined) {
      const restored = restoredSince(cursor);
      const since = restored ?? this.now() - DAY_MS;
      start = await this.pointBefore(server, since);
      if (this.config.zmiany) changes = await this.baseline(server, since);
      notes.push(
        `Ciągłość przerwana: ${
          restored !== undefined
            ? "stan czujki był uszkodzony i został odtworzony od nowa"
            : "brak poprawnego zapisanego punktu"
        }. Czujka nadrabia zgłoszenia${
          this.config.zmiany
            ? ", komentarze i wznowienia (bez zmian samej treści)"
            : ""
        } od ${
          iso(since).slice(0, 10)
        }; mogą się trafić zgłoszenia podane już wcześniej – sprawdź w pamięci, zanim zrobisz coś drugi raz.`,
      );
      restarted = true;
    } else if (first !== undefined) {
      start = first;
    }
    const pending = notes.length ? { notes: notes.map(redact) } : {};
    if (start === undefined) {
      // Najpierw numer, potem zmiany: zgłoszenie założone pomiędzy ma wyższy
      // numer i następny przebieg poda je jako nowe.
      const point: ForgejoCursor = {
        ident: server.ident,
        lastNumber: highest((await this.newest(server, () => true)).rows),
        checked: at,
        ...(this.config.zmiany ? { changes: await this.baseline(server) } : {}),
      };
      return {
        ...common,
        items: [],
        cursor: point,
        notes,
        more: false,
        base: { ...point, ...pending, unconfirmed: true },
      };
    }
    // Zmiany włączone w działającej czujce (albo `start_numer`): od teraz.
    if (this.config.zmiany) changes ??= await this.baseline(server);
    const base: ForgejoCursor | undefined = restarted
      ? {
        ident: server.ident,
        lastNumber: start,
        checked: at,
        ...(changes ? { changes } : {}),
        ...pending,
        unconfirmed: true,
      }
      : undefined;

    const { rows, date } = await this.newest(
      server,
      (page) => page.every((i) => i.number <= start),
    );
    const unseen = rows.filter((i) => i.number > start).reverse();
    const fresh = unseen.slice(0, limit);
    const more = unseen.length > fresh.length;
    const items = fresh.filter((i) => this.wanted(i)).map((i) =>
      this.toItem(
        server.site,
        i,
        this.config.zmiany ? { reason: "nowe" } : {},
      )
    );
    const next: ForgejoCursor = {
      ident: server.ident,
      lastNumber: fresh.at(-1)?.number ?? start,
      checked: at,
    };
    const result = { ...common, items, cursor: next, notes, more, base };
    if (!this.config.zmiany || !changes) return result;
    changes = {
      ...changes,
      fresh: {
        ...changes.fresh,
        ...Object.fromEntries(
          fresh.map((i) => [i.number, this.wanted(i) ? date : 0]),
        ),
      },
    };
    next.changes = changes;
    // Zmiany po ostatniej porcji nowych.
    if (more) return result;
    try {
      const changed = await this.changed(server, changes, next.lastNumber);
      items.push(...changed.items);
      next.changes = changed.changes;
      return result;
    } catch (error) {
      // Bez nowych zgłoszeń to zwykły błąd przebiegu. Z nowymi: one wychodzą,
      // a zmiany od tego samego miejsca przeczyta ponowienie.
      if (!items.length) throw error;
      return {
        ...result,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Zmiany otwartych zgłoszeń od ostatniego odczytu: po jednym elemencie. */
  private async changed(
    server: Server,
    before: Changes,
    lastNumber: number,
  ): Promise<{ items: Item[]; changes: Changes }> {
    const { rows: open, date } = await this.openIssues(server);
    const from = before.since - OVERLAP_MS;
    const since = { since: isoSeconds(from) };
    const { rows: comments } = await this.list(
      server,
      "/issues/comments",
      since,
      parseComment,
    );
    const known = new Set(before.seen);
    const seen = new Set<string>();
    // Wpis nowy dla bota: niewidziany i nie starszy niż odczyt zgłoszenia,
    // które w tej samej paczce poszło jako nowe.
    const isNew = (e: Entry, number: number) => {
      const first = !known.has(e.key) && !seen.has(e.key);
      seen.add(e.key);
      const reported = before.fresh[number];
      return first && e.updated >= from &&
        (reported === undefined || e.updated >= reported);
    };
    const byIssue = new Map<number, Entry[]>();
    for (const c of comments) {
      if (c.issue === null || !isNew(c, c.issue)) continue;
      if (this.own(c.login, c.body)) continue;
      byIssue.set(c.issue, [...byIssue.get(c.issue) ?? [], c]);
    }
    const items: Item[] = [];
    const hashes: Record<string, string> = {};
    const kept = new Map<string, number>(
      comments.map((c) => [c.key, c.updated]),
    );
    for (const issue of [...open].sort((a, b) => a.number - b.number)) {
      // Założone po odczycie nowych: zgłosi je następny przebieg.
      if (issue.number > lastNumber) continue;
      const n = issue.number;
      const hash = await fingerprint(issue);
      hashes[n] = hash;
      const reasons: string[] = [];
      const parts: string[] = [];
      const isFresh = before.fresh[n] !== undefined;
      const old = before.open[n];
      if (issue.updated >= from) {
        const { rows } = await this.list(
          server,
          `/issues/${n}/timeline`,
          since,
          (r) => r,
        );
        let reopened = false;
        for (const r of rows) {
          if (r.type !== "reopen") continue;
          const updated = moment(r.created_at, "zdarzenie");
          const event: Entry = {
            key: `w${r.id}`,
            issue: n,
            login: login(r.user),
            body: "",
            updated,
          };
          kept.set(event.key, updated);
          if (isNew(event, n) && !this.own(event.login, "")) {
            reopened = true;
            parts.push(event.key);
          }
        }
        if (reopened) reasons.push("wznowione");
      }
      if (!isFresh && old === undefined && !reasons.length) {
        // Poprzednio nie było na liście otwartych, a zdarzenie wznowienia
        // jest starsze niż zakładka albo pominięte przez autora.
        if (issue.updated < from) reasons.push("wznowione");
      }
      if (old !== undefined && old !== hash) {
        reasons.push("zmieniony tytuł albo opis");
        parts.push(hash);
      }
      const news = byIssue.get(n) ?? [];
      if (news.length) {
        const authors = [...new Set(news.map((c) => c.login))].join(", ");
        reasons.push(`komentarze: ${news.length} (${authors})`);
        parts.push(...news.map((c) => c.key));
      }
      if (!reasons.length) continue;
      // Odniesienie zależne od treści zmiany: kolejna zmiana tego samego
      // zgłoszenia to inna dostawa (ID powstaje z odniesień).
      const mark = await digest(JSON.stringify([issue.updated, parts]));
      items.push(this.toItem(server.site, issue, {
        ref: `#${n} (zmiana ${mark.slice(0, 8)})`,
        reason: reasons.join("; "),
        text: news.map((c) => c.body),
      }));
    }
    const edge = date - OVERLAP_MS;
    return {
      items,
      changes: {
        open: hashes,
        since: date,
        seen: [...kept].filter(([, t]) => t >= edge).map(([k]) => k),
        fresh: {},
      },
    };
  }

  async recent(count: number): Promise<Item[]> {
    const server = await this.server();
    let read = 0;
    const { rows } = await this.newest(
      server,
      (page) => (read += page.length) >= count,
    );
    return rows.slice(0, count).reverse().filter((i) => this.wanted(i))
      .map((i) => this.toItem(server.site, i));
  }
}

function unique(rows: (Issue | null)[]): Issue[] {
  const byNumber = new Map<number, Issue>();
  for (const i of rows) if (i) byNumber.set(i.number, i);
  return [...byNumber.values()].sort((a, b) => b.number - a.number);
}

function highest(issues: Issue[]): number {
  return Math.max(0, ...issues.map((i) => i.number));
}

async function fingerprints(issues: Issue[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const i of issues) out[i.number] = await fingerprint(i);
  return out;
}
