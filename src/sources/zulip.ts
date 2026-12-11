/**
 * Źródło „zulip”: nowe wiadomości na kanale (opcjonalnie w jednym temacie) albo
 * wiadomości bezpośrednie od wskazanych osób, wykrywane po identyfikatorze
 * wiadomości. Tylko odczyt (`GET /api/v1/messages`). Konto z config.toml Floty:
 * `<konto>.site`, `<konto>.email`, `<konto>.api_key`. Treść idzie tylko do
 * filtrów; wybudzenie dostaje nagłówki i odnośnik, jak przy poczcie.
 */
import { digest } from "../hash.ts";
import { redact, rememberSecret } from "../secrets.ts";
import {
  ConfigError,
  type Item,
  type Origin,
  type PollResult,
  type SecretReader,
  type Source,
} from "../types.ts";
import { onlyKeys } from "../validate.ts";

export interface ZulipConfig {
  konto: string;
  /** Nazwa kanału; brak = wiadomości bezpośrednie od `prywatne_od`. */
  kanal?: string;
  temat?: string;
  prywatne_od: number[];
  /** Tematy pomijane (porównanie bez wielkości liter i bez znacznika „✔ ”). */
  pomin_tematy: string[];
  /** Nadawcy pomijani: adres e-mail albo identyfikator użytkownika. */
  pomin_nadawcow: string[];
  start_id?: number;
}

/** Kursor w stanie demona: identyfikator wiadomości i skrót tożsamości, bez adresów. */
export interface ZulipCursor {
  /** Skrót serwera, konta i zakresu (kanał/temat albo lista nadawców). */
  ident: string;
  /** Ostatnia przetworzona wiadomość (także pominięta filtrami). */
  lastId: number;
  /** Ostatnie pełne sprawdzenie (ISO). */
  checked: string;
  /** Notatki punktu ustalonego w odrzuconym przebiegu (patrz `PollResult.base`). */
  notes?: string[];
  /** Punkt jeszcze niezatwierdzony: niższy `start_id` z pliku ma pierwszeństwo. */
  unconfirmed?: true;
}

export const TIMEOUT_MS = 60_000;
/** Nadrabianie po utracie stanu: najwyżej tyle stron wstecz. */
export const RESTORE_PAGES = 20;
const RESTORE_PAGE = 100;
const DAY_MS = 86_400_000;
const ORIGIN_LIMIT = 120;
const KEY = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

function strings(value: unknown, name: string, max = 100): string[] {
  const list = value ?? [];
  if (
    !Array.isArray(list) || list.length > max ||
    list.some((v) => typeof v !== "string" || !v.trim() || v.length > 200)
  ) {
    throw new ConfigError(`zrodlo.${name}: lista niepustych napisów`);
  }
  return list.map((v: string) => v.trim());
}

export function parseZulipConfig(raw: Record<string, unknown>): ZulipConfig {
  onlyKeys(raw, [
    "konto",
    "kanal",
    "temat",
    "prywatne_od",
    "pomin_tematy",
    "pomin_nadawcow",
    "start_id",
  ], "zrodlo zulip");
  const konto = raw.konto;
  if (typeof konto !== "string" || !KEY.test(konto)) {
    throw new ConfigError(
      "zrodlo.konto: podaj klucz konta z config.toml Floty, np. przyklad.zulip",
    );
  }
  const kanal = raw.kanal;
  const dm = raw.prywatne_od;
  if ((kanal === undefined) === (dm === undefined)) {
    throw new ConfigError("zrodlo zulip: podaj kanal albo prywatne_od");
  }
  if (
    kanal !== undefined &&
    (typeof kanal !== "string" || !kanal.trim() || kanal.length > 200 ||
      /\p{Cc}/u.test(kanal))
  ) {
    throw new ConfigError("zrodlo.kanal: nazwa kanału");
  }
  const temat = raw.temat;
  if (
    temat !== undefined &&
    (kanal === undefined || typeof temat !== "string" || !temat.trim() ||
      temat.length > 200)
  ) {
    throw new ConfigError("zrodlo.temat: napis, tylko razem z kanal");
  }
  if (
    dm !== undefined &&
    (!Array.isArray(dm) || !dm.length || dm.length > 50 ||
      dm.some((v) => !Number.isSafeInteger(v) || v <= 0))
  ) {
    throw new ConfigError(
      "zrodlo.prywatne_od: lista identyfikatorów użytkowników (liczby)",
    );
  }
  const pominTematy = strings(raw.pomin_tematy, "pomin_tematy");
  if (pominTematy.length && kanal === undefined) {
    throw new ConfigError("zrodlo.pomin_tematy: tylko razem z kanal");
  }
  const nadawcy = raw.pomin_nadawcow ?? [];
  if (
    !Array.isArray(nadawcy) || nadawcy.length > 100 ||
    nadawcy.some((v) =>
      !(typeof v === "string" && v.trim()) &&
      !(Number.isSafeInteger(v) && v > 0)
    )
  ) {
    throw new ConfigError(
      "zrodlo.pomin_nadawcow: adresy e-mail albo identyfikatory",
    );
  }
  const start = raw.start_id;
  if (
    start !== undefined &&
    (!Number.isSafeInteger(start) || (start as number) < 0)
  ) {
    throw new ConfigError("zrodlo.start_id: liczba całkowita ≥ 0");
  }
  return {
    konto,
    ...(kanal !== undefined ? { kanal: (kanal as string).trim() } : {}),
    ...(temat !== undefined ? { temat: (temat as string).trim() } : {}),
    prywatne_od: dm === undefined ? [] : [...new Set(dm as number[])].sort(),
    pomin_tematy: pominTematy,
    pomin_nadawcow: nadawcy.map((v) => String(v).trim().toLowerCase()),
    start_id: start as number | undefined,
  };
}

export function zulipSecretKeys(config: ZulipConfig): string[] {
  return ["site", "email", "api_key"].map((k) => `${config.konto}.${k}`);
}

/** Adres serwera: tylko https, bez ścieżki i danych logowania. */
export function normalizeSite(input: string): URL {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("adres serwera Zulip (site) jest nieprawidłowy");
  }
  if (url.protocol !== "https:") {
    throw new Error("adres serwera Zulip musi zaczynać się od https://");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("adres serwera Zulip ma zbędne elementy");
  }
  if (url.pathname.replace(/\/$/, "")) {
    throw new Error(
      "adres serwera Zulip bez ścieżki, np. https://czat.example.com",
    );
  }
  return new URL(url.origin);
}

/** Temat bez znacznika rozwiązania („✔ ”) i wielkości liter. */
function topicKey(topic: string): string {
  return topic.replace(/^✔\s*/u, "").trim().toLowerCase();
}

interface Message {
  id: number;
  direct: boolean;
  channel: string;
  topic: string;
  senderId: number | null;
  email: string;
  name: string;
  content: string;
  timestamp: number | null;
}

function parseMessage(value: unknown): Message | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (!Number.isSafeInteger(r.id)) return null;
  const direct = r.type === "private" || r.type === "direct";
  if (!direct && r.type !== "stream" && r.type !== "channel") return null;
  const text = (v: unknown) => typeof v === "string" ? v : "";
  return {
    id: r.id as number,
    direct,
    channel: direct ? "" : text(r.display_recipient),
    topic: direct ? "" : text(r.subject),
    senderId: Number.isSafeInteger(r.sender_id) ? r.sender_id as number : null,
    email: text(r.sender_email),
    name: text(r.sender_full_name),
    content: text(r.content),
    timestamp: typeof r.timestamp === "number" && Number.isFinite(r.timestamp)
      ? r.timestamp
      : null,
  };
}

function asCursor(value: unknown): ZulipCursor | undefined {
  const c = value as ZulipCursor | undefined;
  return c && typeof c === "object" && typeof c.ident === "string" &&
      Number.isSafeInteger(c.lastId) && c.lastId >= 0 &&
      typeof c.checked === "string" &&
      (c.notes === undefined ||
        Array.isArray(c.notes) &&
          c.notes.every((s) => typeof s === "string")) &&
      (c.unconfirmed === undefined || c.unconfirmed === true)
    ? c
    : undefined;
}

function restoredSince(value: unknown): number | undefined {
  const since = (value as { since?: unknown } | undefined)?.since;
  const ms = typeof since === "string" ? Date.parse(since) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

interface Account {
  site: URL;
  email: string;
  auth: string;
  ident: string;
}

interface Page {
  messages: Message[];
  foundNewest: boolean;
  foundOldest: boolean;
  historyLimited: boolean;
}

export class ZulipSource implements Source {
  readonly description: string;
  /**
   * Pierwszy przebieg ustala punkt „od teraz” (bez wybudzenia), chyba że plik
   * podaje jawny punkt startowy (`start_id`): wtedy to zwykły przebieg i czujka z
   * harmonogramem czeka do pierwszego terminu.
   */
  get startsNow(): boolean {
    return this.config.start_id === undefined;
  }

  constructor(
    private readonly config: ZulipConfig,
    private readonly secret: SecretReader,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.description = config.kanal !== undefined
      ? `zulip: konto ${config.konto}, kanał ${config.kanal}${
        config.temat ? `, temat ${config.temat}` : ""
      }`
      : `zulip: konto ${config.konto}, wiadomości bezpośrednie od ${
        config.prywatne_od.join(", ")
      }`;
  }

  async endpoints(): Promise<string[]> {
    const site = normalizeSite(await this.secret(`${this.config.konto}.site`));
    return [`${site.hostname}:${site.port || "443"}`];
  }

  private origin(): Origin {
    const parts = [{
      name: "konto",
      value: this.config.konto,
      limit: ORIGIN_LIMIT,
    }];
    if (this.config.kanal !== undefined) {
      parts.push({
        name: "kanał",
        value: this.config.kanal,
        limit: ORIGIN_LIMIT,
      });
      if (this.config.temat) {
        parts.push({
          name: "temat",
          value: this.config.temat,
          limit: ORIGIN_LIMIT,
        });
      }
    } else {
      parts.push({
        name: "wiadomości bezpośrednie od",
        value: this.config.prywatne_od.join(", "),
        limit: ORIGIN_LIMIT,
      });
    }
    return { kind: "zulip", parts };
  }

  private async account(): Promise<Account> {
    const k = this.config.konto;
    const site = normalizeSite(await this.secret(`${k}.site`));
    const email = (await this.secret(`${k}.email`)).trim();
    const key = (await this.secret(`${k}.api_key`)).trim();
    if (!email || !key) throw new Error(`konto ${k}: brak email albo api_key`);
    const bytes = new TextEncoder().encode(`${email}:${key}`);
    const token = btoa(String.fromCharCode(...bytes));
    rememberSecret(key);
    rememberSecret(token);
    const ident = await digest(
      [
        site.origin,
        email.toLowerCase(),
        this.config.kanal !== undefined ? "kanal" : "dm",
        (this.config.kanal ?? "").toLowerCase(),
        topicKey(this.config.temat ?? ""),
        this.config.prywatne_od.join(","),
      ].join("\n"),
    );
    return { site, email: email.toLowerCase(), auth: `Basic ${token}`, ident };
  }

  private narrow(): { operator: string; operand: string | number }[] {
    if (this.config.kanal !== undefined) {
      const out: { operator: string; operand: string | number }[] = [{
        // „stream” i „is:private”: starsze nazwy, które przyjmują wszystkie
        // wersje Zulipa („channel” i „is:dm” dopiero od 9.0 i 7.0).
        operator: "stream",
        operand: this.config.kanal,
      }];
      if (this.config.temat) {
        out.push({ operator: "topic", operand: this.config.temat });
      }
      return out;
    }
    const out: { operator: string; operand: string | number }[] = [{
      operator: "is",
      operand: "private",
    }];
    if (this.config.prywatne_od.length === 1) {
      out.push({ operator: "sender", operand: this.config.prywatne_od[0] });
    }
    return out;
  }

  private async page(
    account: Account,
    anchor: string,
    before: number,
    after: number,
  ): Promise<Page> {
    const url = new URL("/api/v1/messages", account.site);
    url.searchParams.set("anchor", anchor);
    url.searchParams.set("num_before", String(before));
    url.searchParams.set("num_after", String(after));
    // „newest” to umowna kotwica ponad wszystkimi wiadomościami.
    if (anchor !== "newest") url.searchParams.set("include_anchor", "false");
    url.searchParams.set("narrow", JSON.stringify(this.narrow()));
    url.searchParams.set("apply_markdown", "false");
    let response: Response;
    try {
      response = await this.fetcher(url, {
        headers: {
          authorization: account.auth,
          accept: "application/json",
          "user-agent": "czujka-botow",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(
        `Zulip: błąd połączenia: ${
          redact(error instanceof Error ? error.message : String(error))
            .slice(0, 200)
        }`,
      );
    }
    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel();
      throw new Error(
        "Zulip przekierował zapytanie; klucza nie wysłano dalej (sprawdź site)",
      );
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed === "object") body = parsed;
    } catch {
      // zostaje pusty
    }
    if (response.status === 429 || body.code === "RATE_LIMIT_HIT") {
      throw new Error("Zulip ograniczył liczbę zapytań (429); czujka ponowi");
    }
    if (response.status === 401) {
      throw new Error(
        "Zulip odrzucił uwierzytelnienie (sprawdź email i api_key)",
      );
    }
    if (!response.ok || body.result !== "success") {
      const code = typeof body.code === "string"
        ? ` ${body.code.slice(0, 40)}`
        : "";
      throw new Error(`Zulip odpowiedział ${response.status}${code}`);
    }
    const rows = Array.isArray(body.messages) ? body.messages : [];
    return {
      messages: rows.flatMap((row) => parseMessage(row) ?? [])
        .sort((a, b) => a.id - b.id),
      foundNewest: body.found_newest === true,
      foundOldest: body.found_oldest === true,
      historyLimited: body.history_limited === true,
    };
  }

  /** Wiadomość z zakresu czujki (kanał/temat albo nadawca DM), nie własna. */
  private inScope(m: Message, account: Account): boolean {
    if (m.email.toLowerCase() === account.email) return false;
    if (this.config.kanal !== undefined) {
      if (m.direct) return false;
      if (m.channel.toLowerCase() !== this.config.kanal.toLowerCase()) {
        return false;
      }
      if (
        this.config.temat && topicKey(m.topic) !== topicKey(this.config.temat)
      ) {
        return false;
      }
      return true;
    }
    return m.direct && m.senderId !== null &&
      this.config.prywatne_od.includes(m.senderId);
  }

  private skipped(m: Message): boolean {
    const deny = this.config.pomin_nadawcow;
    if (
      deny.includes(m.email.toLowerCase()) ||
      (m.senderId !== null && deny.includes(String(m.senderId)))
    ) return true;
    const topic = topicKey(m.topic);
    return this.config.pomin_tematy.some((t) => topicKey(t) === topic);
  }

  private toItem(m: Message, account: Account): Item {
    const fields: Record<string, string> = {
      od: m.name,
      od_adres: m.email,
    };
    if (m.direct) fields.rozmowa = "wiadomość bezpośrednia";
    else {
      fields.kanal = m.channel;
      fields.temat = m.topic;
    }
    if (m.timestamp !== null) {
      fields.data = new Date(m.timestamp * 1000).toISOString();
    }
    fields.link = `${account.site.origin}/#narrow/id/${m.id}`;
    return { ref: `wiadomość ${m.id}`, fields, text: m.content };
  }

  /** Najnowsza wiadomość w zakresie zapytania (0, gdy pusto). */
  private async newest(account: Account): Promise<number> {
    const page = await this.page(account, "newest", 1, 0);
    return page.messages.at(-1)?.id ?? 0;
  }

  /**
   * Punkt sprzed pierwszej wiadomości od chwili `since`: strony wstecz od
   * najnowszej, najwyżej {@link RESTORE_PAGES}. `complete` = sięgnięto `since`.
   */
  private async pointBefore(
    account: Account,
    since: number,
  ): Promise<{ point: number; complete: boolean }> {
    let anchor = "newest";
    let point = await this.newest(account);
    for (let i = 0; i < RESTORE_PAGES; i++) {
      const page = await this.page(account, anchor, RESTORE_PAGE, 0);
      if (!page.messages.length) return { point, complete: true };
      for (const m of [...page.messages].reverse()) {
        if (m.timestamp !== null && m.timestamp * 1000 < since) {
          return { point: m.id, complete: true };
        }
        point = m.id - 1;
      }
      if (page.foundOldest) return { point, complete: true };
      anchor = String(page.messages[0].id);
    }
    return { point, complete: false };
  }

  async poll(cursor: unknown, limit: number): Promise<PollResult> {
    const account = await this.account();
    const origin = this.origin();
    const saved = asCursor(cursor);
    const same = saved?.ident === account.ident;
    const notes: string[] = [];
    const at = new Date(this.now()).toISOString();
    const first = this.config.start_id;
    let start: number | undefined;
    let restarted = false;
    if (same) {
      start = saved.lastId;
      notes.push(...saved.notes ?? []);
      if (saved.unconfirmed && first !== undefined && first < start) {
        start = first;
      }
    } else if (saved) {
      notes.push(
        "Czujka obserwuje teraz inny serwer, konto, kanał, temat albo listę nadawców (zmiana w czujki.toml albo w koncie Floty). " +
          "Nowy punkt startowy: wcześniejsze wiadomości nie budzą; jeśli trzeba, sprawdź je ręcznie.",
      );
    } else if (cursor !== null && cursor !== undefined) {
      const restored = restoredSince(cursor);
      const since = restored ?? this.now() - DAY_MS;
      const { point, complete } = await this.pointBefore(account, since);
      notes.push(
        `Ciągłość przerwana: ${
          restored !== undefined
            ? "stan czujki był uszkodzony i został odtworzony od nowa"
            : "brak poprawnego zapisanego punktu"
        }. Czujka nadrabia wiadomości od ${
          new Date(since).toISOString().slice(0, 10)
        }${
          complete
            ? ""
            : ` (tylko ostatnie ${
              RESTORE_PAGES * RESTORE_PAGE
            }; starsze sprawdź ręcznie)`
        }; mogą się trafić wiadomości zgłoszone już wcześniej – sprawdź w pamięci, zanim zrobisz coś drugi raz.`,
      );
      start = point;
      restarted = true;
    } else if (first !== undefined) {
      start = first;
    }
    const pending = notes.length ? { notes: notes.map(redact) } : {};
    if (start === undefined) {
      const point: ZulipCursor = {
        ident: account.ident,
        lastId: await this.newest(account),
        checked: at,
      };
      return {
        items: [],
        cursor: point,
        notes,
        more: false,
        origin,
        base: { ...point, ...pending, unconfirmed: true },
      };
    }
    const base: ZulipCursor | undefined = restarted
      ? {
        ident: account.ident,
        lastId: start,
        checked: saved?.checked ?? at,
        ...pending,
        unconfirmed: true,
      }
      : undefined;
    const page = await this.page(account, String(start), 0, limit);
    if (page.historyLimited) {
      notes.push(
        "Zulip ograniczył dostępną historię (plan serwera): części wiadomości nie dało się odczytać.",
      );
    }
    const fresh = page.messages.filter((m) => m.id > start);
    const items = fresh
      .filter((m) => this.inScope(m, account) && !this.skipped(m))
      .map((m) => this.toItem(m, account));
    const next: ZulipCursor = {
      ident: account.ident,
      lastId: fresh.at(-1)?.id ?? start,
      checked: at,
    };
    return {
      items,
      cursor: next,
      notes,
      more: !page.foundNewest && fresh.length > 0,
      origin,
      base,
    };
  }

  async recent(count: number): Promise<Item[]> {
    const account = await this.account();
    const page = await this.page(account, "newest", count, 0);
    return page.messages
      .filter((m) => this.inScope(m, account) && !this.skipped(m))
      .map((m) => this.toItem(m, account));
  }
}
