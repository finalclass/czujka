/** Źródło „poczta”: nowe maile w folderze IMAP, wykrywane po UID. Tylko odczyt. */
import { type ByteConn, ImapClient } from "../imap.ts";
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

export interface MailCursor {
  uidvalidity: string;
  uid: number;
}

export type Connect = (host: string, port: number) => Promise<ByteConn>;

const TIMEOUT_MS = 120_000;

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
  readonly fingerprint: string;

  constructor(
    private readonly config: MailConfig,
    private readonly secret: SecretReader,
    private readonly connect: Connect = connectTls,
  ) {
    this.fingerprint = `poczta:${config.konto}:${config.folder}`;
  }

  poll(cursor: unknown, limit: number): Promise<PollResult> {
    return this.session(async (imap) => {
      const validity = await imap.examine(this.config.folder);
      const notes: string[] = [];
      let current = asCursor(cursor);
      if (current && current.uidvalidity !== validity) {
        notes.push(
          `Ciągłość przerwana: folder ${this.config.folder} ma nowe UIDVALIDITY. ` +
            "Maile z tego czasu mogły zostać pominięte; sprawdź skrzynkę ręcznie.",
        );
        current = undefined;
      }
      if (!current) {
        const start = this.config.start_uid;
        const matches = this.config.start_uidvalidity === undefined ||
          this.config.start_uidvalidity === validity;
        if (start !== undefined && matches && !notes.length) {
          current = { uidvalidity: validity, uid: start };
        } else {
          // Punkt startowy: istniejące maile nie budzą bota.
          return {
            items: [],
            cursor: { uidvalidity: validity, uid: await imap.lastUid() },
            notes,
            more: false,
          };
        }
      }
      const uids = await imap.uidsAfter(current.uid);
      const items: Item[] = [];
      let last = current.uid;
      for (const uid of uids.slice(0, limit)) {
        const raw = await imap.fetch(uid);
        last = uid;
        if (raw) items.push(toItem(uid, raw));
      }
      return {
        items,
        cursor: { uidvalidity: validity, uid: last },
        notes,
        more: uids.length > limit,
      };
    });
  }

  recent(count: number): Promise<Item[]> {
    return this.session(async (imap) => {
      await imap.examine(this.config.folder);
      const since = new Date(Date.now() - 30 * 86_400_000);
      const uids = (await imap.uidsSince(since)).slice(-count);
      const items: Item[] = [];
      for (const uid of uids) {
        const raw = await imap.fetch(uid);
        if (raw) items.push(toItem(uid, raw));
      }
      return items;
    });
  }

  private async session<T>(work: (imap: ImapClient) => Promise<T>): Promise<T> {
    const host = await this.secret(`${this.config.konto}.imap_host`);
    const port = Number(await this.secret(`${this.config.konto}.imap_port`));
    if (!Number.isSafeInteger(port) || port <= 0) {
      throw new Error(
        `Nieprawidłowy ${this.config.konto}.imap_port w config.toml Floty.`,
      );
    }
    const user = await this.secret(`${this.config.konto}.user`);
    const password = await this.secret(`${this.config.konto}.app_password`);
    const conn = await this.connect(host, port);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      safeClose(conn);
    }, TIMEOUT_MS);
    try {
      const imap = new ImapClient(conn);
      await imap.greeting();
      await imap.login(user, password);
      const result = await work(imap);
      await imap.logout();
      return result;
    } catch (error) {
      if (timedOut) throw new Error("Przekroczono czas połączenia IMAP.");
      throw error;
    } finally {
      clearTimeout(timer);
      safeClose(conn);
    }
  }
}

function toItem(uid: number, raw: Uint8Array): Item {
  const mail = parseMail(raw);
  const h = (name: string) => mail.headers.get(name) ?? "";
  return {
    ref: `UID ${uid}`,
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
}

function asCursor(value: unknown): MailCursor | undefined {
  const c = value as MailCursor | undefined;
  return c && typeof c.uidvalidity === "string" && Number.isSafeInteger(c.uid)
    ? c
    : undefined;
}

function safeClose(conn: ByteConn): void {
  try {
    conn.close();
  } catch {
    // już zamknięte
  }
}
