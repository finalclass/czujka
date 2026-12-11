/**
 * Minimalny klient IMAP tylko do odczytu: EXAMINE, UID SEARCH, UID FETCH BODY.PEEK[].
 * Nigdy nie wysyła STORE ani SELECT, więc nie zmienia flag (np. „przeczytane”).
 */

export interface ByteConn {
  read(buffer: Uint8Array): Promise<number | null>;
  write(buffer: Uint8Array): Promise<number>;
  close(): void;
}

/** Odpowiedź serwera: linie tekstowe i literały (surowe bajty) w kolejności. */
interface Response {
  lines: string[];
  literals: Uint8Array[];
}

const MAX_LITERAL = 20_000_000;
/** Z dużych maili pobieramy tylko początek; wystarcza na nagłówki i tekst. */
export const FETCH_LIMIT = 10_000_000;

export class ImapError extends Error {}

export class ImapClient {
  private tag = 0;
  private buffer = new Uint8Array(0);
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });

  constructor(private readonly conn: ByteConn) {}

  async greeting(): Promise<void> {
    const line = await this.readLine();
    if (!/^\* (OK|PREAUTH)\b/i.test(line)) {
      throw new ImapError("Serwer IMAP nie przywitał połączenia.");
    }
  }

  async login(user: string, password: string): Promise<void> {
    await this.command(
      `LOGIN ${quote(user)} ${quote(password)}`,
      "Logowanie IMAP nie powiodło się.",
    );
  }

  /** Otwiera folder tylko do odczytu; zwraca UIDVALIDITY. */
  async examine(folder: string): Promise<string> {
    const { lines } = await this.command(
      `EXAMINE ${quote(folder)}`,
      "Nie można otworzyć folderu IMAP.",
    );
    const match = /\[UIDVALIDITY ([0-9]+)\]/i.exec(lines.join("\n"));
    if (!match) throw new ImapError("Serwer IMAP nie podał UIDVALIDITY.");
    return match[1];
  }

  /** UID-y większe niż `after`, rosnąco. */
  async uidsAfter(after: number): Promise<number[]> {
    const { lines } = await this.command(
      `UID SEARCH UID ${after + 1}:*`,
      "Wyszukiwanie IMAP nie powiodło się.",
    );
    return parseSearch(lines, after);
  }

  /** Najwyższy UID w folderze albo 0, gdy folder jest pusty. */
  async lastUid(): Promise<number> {
    return Math.max(0, ...(await this.search("UID *")));
  }

  /** UID-y wiadomości od podanego dnia, rosnąco. */
  async uidsSince(date: Date): Promise<number[]> {
    const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
    const day = `${date.getUTCDate()}-${
      months[date.getUTCMonth()]
    }-${date.getUTCFullYear()}`;
    return await this.search(`SINCE ${day}`);
  }

  private async search(criteria: string): Promise<number[]> {
    const { lines } = await this.command(
      `UID SEARCH ${criteria}`,
      "Wyszukiwanie IMAP nie powiodło się.",
    );
    return parseSearch(lines, 0);
  }

  /** Wiadomość (najwyżej FETCH_LIMIT bajtów) bez zmiany flag; `null`, gdy UID zniknął. Zawsze po jednym UID. */
  async fetch(uid: number): Promise<Uint8Array | null> {
    const { literals } = await this.command(
      `UID FETCH ${uid} (UID BODY.PEEK[]<0.${FETCH_LIMIT}>)`,
      "Pobranie wiadomości IMAP nie powiodło się.",
    );
    return literals[0] ?? null;
  }

  async logout(): Promise<void> {
    try {
      await this.command("LOGOUT", "");
    } catch {
      // Serwer może zamknąć połączenie pierwszy.
    }
  }

  private async command(body: string, failure: string): Promise<Response> {
    const tag = `C${++this.tag}`;
    await this.write(`${tag} ${body}\r\n`);
    const res: Response = { lines: [], literals: [] };
    while (true) {
      let line = await this.readLine();
      // Literał {n} na końcu linii: następne n bajtów to dane, potem ciąg dalszy linii.
      let lit = /\{(\d+)\}$/.exec(line);
      while (lit) {
        const size = Number(lit[1]);
        if (size > MAX_LITERAL) throw new ImapError("Za duża wiadomość IMAP.");
        res.literals.push(await this.readBytes(size));
        line = line.slice(0, lit.index) + (await this.readLine());
        lit = /\{(\d+)\}$/.exec(line);
      }
      if (line.startsWith(`${tag} `)) {
        if (/^OK\b/i.test(line.slice(tag.length + 1))) return res;
        throw new ImapError(failure);
      }
      res.lines.push(line);
    }
  }

  private async write(text: string): Promise<void> {
    const data = new TextEncoder().encode(text);
    let offset = 0;
    while (offset < data.length) {
      const n = await this.conn.write(data.subarray(offset));
      if (n <= 0) throw new ImapError("Połączenie IMAP zostało zamknięte.");
      offset += n;
    }
  }

  private async readLine(): Promise<string> {
    while (true) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl >= 0) {
        const line = this.buffer.subarray(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        return this.decoder.decode(line).replace(/\r$/, "");
      }
      if (this.buffer.length > 1_000_000) {
        throw new ImapError("Za długa linia IMAP.");
      }
      await this.fill();
    }
  }

  /** Czyta literał wprost do bufora docelowego (bez kopiowania przy każdym kawałku). */
  private async readBytes(count: number): Promise<Uint8Array> {
    const out = new Uint8Array(count);
    let filled = Math.min(count, this.buffer.length);
    out.set(this.buffer.subarray(0, filled));
    this.buffer = this.buffer.slice(filled);
    while (filled < count) {
      const n = await this.conn.read(out.subarray(filled));
      if (n === null || n <= 0) {
        throw new ImapError("Połączenie IMAP zostało zamknięte.");
      }
      filled += n;
    }
    return out;
  }

  private async fill(): Promise<void> {
    const chunk = new Uint8Array(65536);
    const n = await this.conn.read(chunk);
    if (n === null || n <= 0) {
      throw new ImapError("Połączenie IMAP zostało zamknięte.");
    }
    const merged = new Uint8Array(this.buffer.length + n);
    merged.set(this.buffer);
    merged.set(chunk.subarray(0, n), this.buffer.length);
    this.buffer = merged;
  }
}

export function quote(value: string): string {
  if (/\p{Cc}/u.test(value)) {
    throw new ImapError("Wartość IMAP zawiera znak sterujący.");
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** Liczby z odpowiedzi `* SEARCH`, większe niż `after`, rosnąco. */
function parseSearch(lines: string[], after: number): number[] {
  const uids = new Set<number>();
  for (const line of lines) {
    const m = /^\* SEARCH\b(.*)$/i.exec(line);
    if (!m) continue;
    for (const token of m[1].trim().split(/\s+/)) {
      const uid = Number(token);
      // `n:*` zwraca ostatni UID nawet wtedy, gdy jest mniejszy niż n.
      if (token && Number.isSafeInteger(uid) && uid > after) uids.add(uid);
    }
  }
  return [...uids].sort((a, b) => a - b);
}
