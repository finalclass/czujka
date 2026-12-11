/** Źródło „poczta”: nowe maile w folderze IMAP, wykrywane po UID. Tylko odczyt. */
import { type ByteConn, FETCH_LIMIT, ImapClient } from "../imap.ts";
import { digest } from "../hash.ts";
import { redact } from "../secrets.ts";
import { address, parseMail } from "../mime.ts";
import { onlyKeys } from "../validate.ts";
import {
  ConfigError,
  type Item,
  type Origin,
  type PollResult,
  type SecretReader,
  type Source,
} from "../types.ts";

export interface MailConfig {
  konto: string;
  folder: string;
  start_uid?: number;
  start_uidvalidity?: string;
}

/** Kursor w stanie demona; nie zawiera adresów ani nazw serwerów, tylko skróty. */
export interface MailCursor {
  /** Skrót z hosta, portu, użytkownika i folderu: tożsamość skrzynki. */
  mailbox: string;
  uidvalidity: string;
  uid: number;
  /** Ostatnie pełne sprawdzenie (ISO), od niego nadrabia się po przerwie. */
  checked: string;
  /** Skróty Message-ID ostatnio przetworzonych maili (nadrabianie bez powtórek). */
  seen: string[];
  /** Trwające nadrabianie po przerwie; tylko w nim Message-ID wyklucza powtórkę. */
  catchUp?: CatchUp;
  /**
   * Notatki punktu ustalonego w odrzuconym przebiegu (patrz `PollResult.base`);
   * następny przebieg je zgłasza.
   */
  notes?: string[];
  /**
   * Punkt z odrzuconego przebiegu, jeszcze niezatwierdzony: niższy `start_uid`
   * z aktualnego pliku (ta sama skrzynka i UIDVALIDITY) ma przed nim pierwszeństwo.
   */
  unconfirmed?: true;
}

export interface CatchUp {
  /** Nadrabianie obejmuje UID-y do tej granicy (włącznie). */
  until: number;
  /**
   * Skróty Message-ID zgłoszone PRZED przerwą, zamrożone na starcie nadrabiania.
   * Maile napotkane w trakcie nadrabiania nie wykluczają się nawzajem.
   */
  seen: string[];
}

export type Connect = (host: string, port: number) => Promise<ByteConn>;

/** Limity czasu poszczególnych etapów (ms). */
export const TIMEOUTS = {
  connect: 30_000,
  login: 30_000,
  command: 60_000,
  mail: 120_000,
};
const SEEN_LIMIT = 500;
/** Limit konta i folderu w linii `Źródło:` wybudzenia (każde osobno). */
export const ORIGIN_LIMIT = 120;
const DAY_MS = 86_400_000;

export function parseMailConfig(raw: Record<string, unknown>): MailConfig {
  const konto = raw.konto;
  if (
    typeof konto !== "string" ||
    !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(konto)
  ) {
    throw new ConfigError(
      "zrodlo.konto: podaj klucz konta z config.toml Floty, np. przyklad.mail",
    );
  }
  const folder = raw.folder ?? "INBOX";
  if (typeof folder !== "string" || !folder || /\p{Cc}/u.test(folder)) {
    throw new ConfigError("zrodlo.folder: nieprawidłowa nazwa folderu");
  }
  const start = raw.start_uid;
  if (
    start !== undefined &&
    (!Number.isSafeInteger(start) || (start as number) < 0)
  ) {
    throw new ConfigError("zrodlo.start_uid: liczba całkowita ≥ 0");
  }
  const validity = raw.start_uidvalidity;
  if (validity !== undefined && !/^[0-9]+$/.test(String(validity))) {
    throw new ConfigError("zrodlo.start_uidvalidity: liczba");
  }
  onlyKeys(
    raw,
    ["konto", "folder", "start_uid", "start_uidvalidity"],
    "zrodlo poczta",
  );
  return {
    konto,
    folder,
    start_uid: start as number | undefined,
    start_uidvalidity: validity === undefined ? undefined : String(validity),
  };
}

/** Klucze config.toml Floty potrzebne źródłu. */
export function mailSecretKeys(config: MailConfig): string[] {
  return ["user", "app_password", "imap_host", "imap_port"].map((k) =>
    `${config.konto}.${k}`
  );
}

export const connectTls: Connect = (hostname, port) =>
  Deno.connectTls({ hostname, port });

export class MailSource implements Source {
  readonly description: string;
  /**
   * Pierwszy przebieg ustala punkt „od teraz” (bez wybudzenia), chyba że plik
   * podaje jawny punkt startowy (`start_uid`): wtedy to zwykły przebieg i czujka z
   * harmonogramem czeka do pierwszego terminu.
   */
  get startsNow(): boolean {
    return this.config.start_uid === undefined;
  }

  constructor(
    private readonly config: MailConfig,
    private readonly secret: SecretReader,
    private readonly connect: Connect = connectTls,
    private readonly timeouts = TIMEOUTS,
    private readonly now: () => number = Date.now,
  ) {
    this.description = `poczta: konto ${config.konto}, folder ${config.folder}`;
  }

  async endpoints(): Promise<string[]> {
    const { host, port } = await this.server();
    return [`${host}:${port}`];
  }

  poll(cursor: unknown, limit: number): Promise<PollResult> {
    return this.session(async (imap, mailbox, step) => {
      const validity = await step(imap.examine(this.config.folder));
      // Osobne wartości z własnymi limitami; UIDVALIDITY zawsze w całości. Pełne
      // konto i folder są w dzienniku i w `czujka status` (opis czujki).
      const origin: Origin = {
        kind: "poczta",
        parts: [
          { name: "konto", value: this.config.konto, limit: ORIGIN_LIMIT },
          { name: "UIDVALIDITY", value: validity },
          { name: "folder", value: this.config.folder, limit: ORIGIN_LIMIT },
        ],
      };
      const saved = asCursor(cursor);
      const same = saved?.mailbox === mailbox &&
        saved.uidvalidity === validity;
      const notes: string[] = [];
      let start: number | undefined;
      let seen = saved?.seen ?? [];
      // Nadrabianie: tylko do granicy i tylko wobec maili sprzed przerwy.
      let catchUp = same ? saved.catchUp : undefined;
      let restarted = false;
      const first = this.config.start_uid;
      const firstMatches = first !== undefined &&
        (this.config.start_uidvalidity === undefined ||
          this.config.start_uidvalidity === validity);
      if (same) {
        start = saved.uid;
        notes.push(...saved.notes ?? []);
        // Jawny start_uid z pliku wygrywa z niezatwierdzonym punktem, gdy leży niżej.
        if (saved.unconfirmed && firstMatches && first < start) start = first;
      } else if (saved && saved.mailbox !== mailbox) {
        notes.push(
          "Czujka obserwuje teraz inną skrzynkę lub folder (zmiana w czujki.toml albo w koncie Floty). " +
            "Nowy punkt startowy: wcześniejsze maile w tej skrzynce nie budzą; jeśli trzeba, sprawdź je ręcznie.",
        );
        seen = [];
      } else if (cursor !== null && cursor !== undefined) {
        // Ta sama skrzynka z nowym UIDVALIDITY, kursor nieczytelny albo stan odtworzony.
        const restored = restoredSince(cursor);
        const since = new Date(
          restored ??
            (Date.parse(saved?.checked ?? "") || this.now()) - DAY_MS,
        );
        const reason = saved
          ? `folder ${this.config.folder} ma nowe UIDVALIDITY`
          : restored !== undefined
          ? "stan czujki był uszkodzony i został odtworzony od nowa"
          : "brak poprawnego zapisanego punktu";
        notes.push(
          `Ciągłość przerwana: ${reason}. Czujka nadrabia maile od ${
            since.toISOString().slice(0, 10)
          }; ${
            seen.length
              ? "już zgłoszone pomija po Message-ID, ale mail bez Message-ID może przyjść drugi raz."
              : "mogą się trafić maile zgłoszone już wcześniej – sprawdź w pamięci, zanim zrobisz coś drugi raz."
          }`,
        );
        // Granica przed wyszukiwaniem: wszystko powyżej obsłuży zwykły przebieg.
        const boundary = await step(imap.lastUid());
        const found = (await step(imap.uidsSince(since))).filter((u) =>
          u <= boundary
        );
        start = found.length ? found[0] - 1 : boundary;
        catchUp = boundary > start
          ? { until: boundary, seen: [...seen] }
          : undefined;
        restarted = true;
      } else if (firstMatches) {
        start = first;
      }
      const at = new Date(this.now()).toISOString();
      // Uwagi trafiają do stanu: maskowane jak wszystko, co zapisywane.
      const pending = notes.length ? { notes: notes.map(redact) } : {};
      if (start === undefined) {
        // Punkt startowy: istniejące maile nie budzą bota.
        const point: MailCursor = {
          mailbox,
          uidvalidity: validity,
          uid: await step(imap.lastUid()),
          checked: at,
          seen,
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
      // Nowy początek nadrabiania (granica i zamrożone `seen`) przetrwa odrzucenie
      // wyniku; zwykły przebieg i `start_uid` z pliku nie potrzebują tego.
      // Także przy pustym SEARCH SINCE (granica = punkt, bez catchUp).
      const base: MailCursor | undefined = restarted
        ? {
          mailbox,
          uidvalidity: validity,
          uid: start,
          checked: saved?.checked ?? at,
          seen,
          ...(catchUp ? { catchUp } : {}),
          ...pending,
          unconfirmed: true,
        }
        : undefined;
      const uids = await step(imap.uidsAfter(start));
      const items: Item[] = [];
      let last = start;
      let error: string | undefined;
      for (const uid of uids.slice(0, limit)) {
        let raw: Uint8Array | null;
        try {
          raw = await step(imap.fetch(uid), this.timeouts.mail);
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
          break;
        }
        last = uid;
        if (!raw) continue;
        const item = toItem(uid, raw);
        const id = item.fields.message_id
          ? await digest(item.fields.message_id.trim().toLowerCase())
          : undefined;
        // Przy każdej niepewności (brak Message-ID, poza granicą) mail idzie dalej.
        if (
          id && catchUp && uid <= catchUp.until && catchUp.seen.includes(id)
        ) {
          continue;
        }
        if (id && !seen.includes(id)) seen = [...seen, id].slice(-SEEN_LIMIT);
        items.push(item);
      }
      if (error && last === start) throw new Error(error);
      const next: MailCursor = {
        mailbox,
        uidvalidity: validity,
        uid: last,
        checked: error && saved?.checked ? saved.checked : at,
        seen,
      };
      // Porcja bez błędu objęła wszystkie UID-y po punkcie: zakres wyczerpany,
      // nawet gdy graniczny UID zniknął (nowe maile mają wyższe UID-y).
      const exhausted = !error && uids.length <= limit;
      if (catchUp && last < catchUp.until && !exhausted) {
        next.catchUp = catchUp;
      }
      return {
        items,
        cursor: next,
        notes,
        more: error ? true : uids.length > limit,
        origin,
        error,
        base,
      };
    });
  }

  recent(count: number): Promise<Item[]> {
    return this.session(async (imap, _mailbox, step) => {
      await step(imap.examine(this.config.folder));
      const since = new Date(this.now() - 30 * DAY_MS);
      const uids = (await step(imap.uidsSince(since))).slice(-count);
      const items: Item[] = [];
      for (const uid of uids) {
        const raw = await step(imap.fetch(uid), this.timeouts.mail);
        if (raw) items.push(toItem(uid, raw));
      }
      return items;
    });
  }

  private async server(): Promise<{ host: string; port: number }> {
    const host = await this.secret(`${this.config.konto}.imap_host`);
    const port = Number(await this.secret(`${this.config.konto}.imap_port`));
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
      throw new Error(
        `Nieprawidłowy ${this.config.konto}.imap_port w config.toml Floty.`,
      );
    }
    if (!/^[A-Za-z0-9.-]+$/.test(host)) {
      throw new Error(
        `Nieprawidłowy ${this.config.konto}.imap_host w config.toml Floty.`,
      );
    }
    return { host, port };
  }

  private async session<T>(
    work: (imap: ImapClient, mailbox: string, step: Step) => Promise<T>,
  ): Promise<T> {
    const { host, port } = await this.server();
    const user = await this.secret(`${this.config.konto}.user`);
    const password = await this.secret(`${this.config.konto}.app_password`);
    const mailbox = await digest(
      `${host}\n${port}\n${user}\n${this.config.folder}`,
    );
    const conn = await connectWithin(
      this.connect(host, port),
      this.timeouts.connect,
    );
    const step: Step = (promise, ms = this.timeouts.command) =>
      within(conn, promise, ms);
    try {
      const imap = new ImapClient(conn);
      await within(
        conn,
        imap.greeting().then(() => imap.login(user, password)),
        this.timeouts.login,
      );
      const result = await work(imap, mailbox, step);
      await step(imap.logout()).catch(() => {});
      return result;
    } finally {
      safeClose(conn);
    }
  }
}

type Step = <T>(promise: Promise<T>, ms?: number) => Promise<T>;

/** Po przekroczeniu czasu zamyka połączenie, więc wiszący odczyt też się kończy. */
function within<T>(
  conn: ByteConn,
  promise: Promise<T>,
  ms: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      safeClose(conn);
      reject(new Error("Przekroczono czas odpowiedzi serwera IMAP."));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function connectWithin(
  pending: Promise<ByteConn>,
  ms: number,
): Promise<ByteConn> {
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(new Error("Przekroczono czas łączenia z serwerem IMAP."));
    }, ms);
  });
  pending.then((conn) => late && safeClose(conn), () => {});
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function toItem(uid: number, raw: Uint8Array): Item {
  const ref = `UID ${uid}`;
  try {
    const mail = parseMail(raw);
    const h = (name: string) => mail.headers.get(name) ?? "";
    const item: Item = {
      ref,
      fields: {
        od: h("from"),
        od_adres: address(h("from")),
        do: h("to"),
        temat: h("subject"),
        data: h("date"),
        message_id: h("message-id"),
        zalaczniki: mail.attachments.join(", "),
      },
      text: mail.text,
    };
    if (raw.length >= FETCH_LIMIT || mail.truncated) item.incomplete = true;
    return item;
  } catch {
    return {
      ref,
      fields: {},
      text: "",
      problem: "nie udało się odczytać maila",
    };
  }
}

function asCursor(value: unknown): MailCursor | undefined {
  const c = value as MailCursor | undefined;
  return c && typeof c === "object" && typeof c.mailbox === "string" &&
      typeof c.uidvalidity === "string" && Number.isSafeInteger(c.uid) &&
      typeof c.checked === "string" && Array.isArray(c.seen) &&
      c.seen.every((s) => typeof s === "string") &&
      (c.catchUp === undefined || validCatchUp(c.catchUp)) &&
      (c.notes === undefined ||
        Array.isArray(c.notes) &&
          c.notes.every((s) => typeof s === "string")) &&
      (c.unconfirmed === undefined || c.unconfirmed === true)
    ? c
    : undefined;
}

function validCatchUp(value: unknown): boolean {
  const c = value as CatchUp | undefined;
  return !!c && typeof c === "object" && Number.isSafeInteger(c.until) &&
    Array.isArray(c.seen) && c.seen.every((s) => typeof s === "string");
}

/** Kursor odtworzony po utracie stanu (`{ since }`): od kiedy nadrabiać (ms). */
function restoredSince(value: unknown): number | undefined {
  const since = (value as { since?: unknown } | undefined)?.since;
  const ms = typeof since === "string" ? Date.parse(since) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function safeClose(conn: ByteConn): void {
  try {
    conn.close();
  } catch {
    // już zamknięte
  }
}
