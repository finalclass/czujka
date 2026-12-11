/** Źródło „poczta”: nowe maile w folderze IMAP, wykrywane po UID. Tylko odczyt. */
import { type ByteConn, FETCH_LIMIT, ImapClient } from "../imap.ts";
import { digest } from "../hash.ts";
import { address, parseMail } from "../mime.ts";
import { onlyKeys } from "../validate.ts";
import {
  ConfigError,
  type Item,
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
  /** Skrót z hosta, użytkownika i folderu: tożsamość skrzynki. */
  mailbox: string;
  uidvalidity: string;
  uid: number;
  /** Ostatnie pełne sprawdzenie (ISO), od niego nadrabia się po przerwie. */
  checked: string;
  /** Skróty Message-ID ostatnio przetworzonych maili (nadrabianie bez powtórek). */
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
      const origin = `${this.description}, UIDVALIDITY ${validity}`;
      const saved = asCursor(cursor);
      const notes: string[] = [];
      let start: number | undefined;
      let seen = saved?.seen ?? [];
      const checked = saved?.checked ?? partialChecked(cursor);
      if (saved?.mailbox === mailbox && saved.uidvalidity === validity) {
        start = saved.uid;
      } else if (saved && saved.mailbox !== mailbox) {
        notes.push(
          "Czujka obserwuje teraz inną skrzynkę lub folder (zmiana w czujki.toml albo w koncie Floty). " +
            "Nowy punkt startowy: wcześniejsze maile w tej skrzynce nie budzą; jeśli trzeba, sprawdź je ręcznie.",
        );
        seen = [];
      } else if (cursor !== undefined) {
        // Ta sama skrzynka z nowym UIDVALIDITY albo kursor nieczytelny lub utracony.
        const since = new Date(
          (Date.parse(checked ?? "") || this.now()) - DAY_MS,
        );
        const reason = saved
          ? `folder ${this.config.folder} ma nowe UIDVALIDITY`
          : "brak poprawnego zapisanego punktu";
        notes.push(
          `Ciągłość przerwana: ${reason}. Czujka nadrabia maile od ${
            since.toISOString().slice(0, 10)
          }; ${
            seen.length
              ? "już zgłoszone pomija po Message-ID, ale mail bez Message-ID może przyjść drugi raz."
              : "część z nich mogła już być zgłoszona wcześniej."
          }`,
        );
        const uids = await step(imap.uidsSince(since));
        start = uids.length ? uids[0] - 1 : await step(imap.lastUid());
      } else {
        const first = this.config.start_uid;
        const matches = this.config.start_uidvalidity === undefined ||
          this.config.start_uidvalidity === validity;
        if (first !== undefined && matches) start = first;
      }
      const at = new Date(this.now()).toISOString();
      if (start === undefined) {
        // Punkt startowy: istniejące maile nie budzą bota.
        return {
          items: [],
          cursor: {
            mailbox,
            uidvalidity: validity,
            uid: await step(imap.lastUid()),
            checked: at,
            seen,
          },
          notes,
          more: false,
          origin,
        };
      }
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
        if (id && seen.includes(id)) continue;
        if (id) seen = [...seen, id].slice(-SEEN_LIMIT);
        items.push(item);
      }
      if (error && last === start) throw new Error(error);
      return {
        items,
        cursor: {
          mailbox,
          uidvalidity: validity,
          uid: last,
          checked: error && checked ? checked : at,
          seen,
        },
        notes,
        more: error ? true : uids.length > limit,
        origin,
        error,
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
    const mailbox = await digest(`${host}\n${user}\n${this.config.folder}`);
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
      c.seen.every((s) => typeof s === "string")
    ? c
    : undefined;
}

/** Kursor odtworzony po utracie stanu: zna tylko czas ostatniego sprawdzenia. */
function partialChecked(value: unknown): string | undefined {
  const checked = (value as { checked?: unknown } | undefined)?.checked;
  return typeof checked === "string" ? checked : undefined;
}

function safeClose(conn: ByteConn): void {
  try {
    conn.close();
  } catch {
    // już zamknięte
  }
}
