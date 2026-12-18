/** Atrapy do testów: serwer IMAP w pamięci, źródło, skrypt config.ts i t3. */
import type { ByteConn } from "../imap.ts";
import type { Item, PollResult, Source } from "../types.ts";

let mailCounter = 0;

export function mail(
  o: {
    from?: string;
    subject?: string;
    body?: string;
    extra?: string;
    id?: string;
  },
): string {
  return [
    `From: ${o.from ?? "Nadawca <nadawca@example.com>"}`,
    "To: odbiorca@example.org",
    `Subject: ${o.subject ?? "Temat"}`,
    "Date: Thu, 10 Dec 2026 10:00:00 +0000",
    `Message-ID: <${o.id ?? `m${++mailCounter}`}@example.com>`,
    "MIME-Version: 1.0",
    o.extra ?? "Content-Type: text/plain; charset=utf-8",
    "",
    o.body ?? "Treść.",
    "",
  ].join("\r\n");
}

/** Serwer IMAP w pamięci; rozumie tylko polecenia, których używa klient. */
export class FakeImap {
  uidvalidity = "100";
  messages = new Map<number, string>();
  commands: string[] = [];
  /** Kawałki odczytu (sprawdza składanie literałów z wielu odczytów). */
  chunk = 7;
  /** UID-y, przy których pobraniu serwer milknie (test limitów czasu). */
  hang = new Set<number>();
  /** Wynik UID SEARCH SINCE (domyślnie wszystkie UID-y). */
  since?: number[];
  /** Wywoływane po odpowiedzi na UID SEARCH SINCE (np. mail w trakcie). */
  afterSince?: () => void;

  add(uid: number, raw: string): void {
    this.messages.set(uid, raw);
  }

  conn(): ByteConn {
    const enc = new TextEncoder();
    let out: Uint8Array = enc.encode("* OK fake IMAP ready\r\n");
    let pending = "";
    let closed = false;
    let stalled = false;
    const waiters: ((n: null) => void)[] = [];
    const push = (data: Uint8Array) => {
      const merged = new Uint8Array(out.length + data.length);
      merged.set(out);
      merged.set(data, out.length);
      out = merged;
    };
    const reply = (text: string) => push(enc.encode(text));
    const handle = (line: string) => {
      const [tag, ...rest] = line.split(" ");
      const cmd = rest.join(" ");
      this.commands.push(cmd.startsWith("LOGIN") ? "LOGIN ***" : cmd);
      const uids = [...this.messages.keys()].sort((a, b) => a - b);
      let m: RegExpExecArray | null;
      if (cmd.startsWith("LOGIN")) reply(`${tag} OK logged in\r\n`);
      else if (cmd === 'EXAMINE "Brak"') reply(`${tag} NO no such mailbox\r\n`);
      else if (cmd.startsWith("EXAMINE")) {
        reply(
          `* ${uids.length} EXISTS\r\n* OK [UIDVALIDITY ${this.uidvalidity}] ok\r\n`,
        );
        reply(`${tag} OK [READ-ONLY] done\r\n`);
      } else if ((m = /^UID SEARCH UID (\d+):\*$/.exec(cmd))) {
        const from = Number(m[1]);
        let found = uids.filter((u) => u >= from);
        if (!found.length && uids.length) found = [uids[uids.length - 1]];
        reply(`* SEARCH ${found.join(" ")}\r\n${tag} OK done\r\n`);
      } else if (cmd === "UID SEARCH UID *") {
        reply(`* SEARCH ${uids.slice(-1).join(" ")}\r\n${tag} OK done\r\n`);
      } else if (cmd.startsWith("UID SEARCH SINCE")) {
        reply(
          `* SEARCH ${(this.since ?? uids).join(" ")}\r\n${tag} OK done\r\n`,
        );
        this.afterSince?.();
      } else if (
        (m = /^UID FETCH (\d+) \(UID BODY\.PEEK\[\]<0\.(\d+)>\)$/.exec(cmd))
      ) {
        const raw = this.messages.get(Number(m[1]));
        if (this.hang.has(Number(m[1]))) {
          stalled = true;
          return;
        }
        if (raw !== undefined) {
          const bytes = enc.encode(raw).slice(0, Number(m[2]));
          reply(`* 1 FETCH (UID ${m[1]} BODY[]<0> {${bytes.length}}\r\n`);
          push(bytes);
          reply(")\r\n");
        }
        reply(`${tag} OK done\r\n`);
      } else if (cmd === "LOGOUT") reply(`* BYE\r\n${tag} OK bye\r\n`);
      else reply(`${tag} BAD unsupported\r\n`);
    };
    return {
      read: (buffer) => {
        if (closed) return Promise.resolve(null);
        if (!out.length && stalled) {
          return new Promise<null>((r) => waiters.push(r));
        }
        if (!out.length) return Promise.resolve(null);
        const n = Math.min(buffer.length, out.length, this.chunk);
        buffer.set(out.subarray(0, n));
        out = out.slice(n);
        return Promise.resolve(n);
      },
      write: (data) => {
        pending += new TextDecoder().decode(data);
        let nl: number;
        while ((nl = pending.indexOf("\r\n")) >= 0) {
          handle(pending.slice(0, nl));
          pending = pending.slice(nl + 2);
        }
        return Promise.resolve(data.length);
      },
      close: () => {
        closed = true;
        for (const wake of waiters.splice(0)) wake(null);
      },
    };
  }
}

/** Źródło w pamięci: kolejne elementy po numerze. */
export class FakeSource implements Source {
  items: Item[] = [];
  notes: string[] = [];
  error: Error | undefined;
  polls = 0;

  constructor(readonly description = "atrapa") {}

  endpoints(): Promise<string[]> {
    return Promise.resolve([]);
  }

  poll(cursor: unknown, limit: number): Promise<PollResult> {
    this.polls++;
    if (this.error) return Promise.reject(this.error);
    const after = typeof cursor === "number" ? cursor : -1;
    const fresh = this.items.filter((_, i) => i > after);
    const taken = fresh.slice(0, limit);
    const notes = this.notes;
    this.notes = [];
    return Promise.resolve({
      items: taken,
      cursor: after + taken.length,
      notes,
      more: fresh.length > limit,
    });
  }

  recent(count: number): Promise<Item[]> {
    return Promise.resolve(this.items.slice(-count));
  }
}

export function item(n: number, subject: string, text = ""): Item {
  return {
    ref: `UID ${n}`,
    fields: { od: "Nadawca <n@example.com>", temat: subject },
    text,
  };
}

/** Plik wykonywalny w katalogu tymczasowym. */
export async function script(
  dir: string,
  name: string,
  body: string,
): Promise<string> {
  const path = `${dir}/${name}`;
  await Deno.writeTextFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

/** Atrapa config.ts Floty: zna podane klucze, inne kończą się kodem 1. */
export function fakeConfigScript(
  dir: string,
  values: Record<string, string>,
): Promise<string> {
  const cases = Object.entries(values)
    .map(([k, v]) => `  ${k}) printf '%s\\n' '${v}' ;;`)
    .join("\n");
  return script(
    dir,
    "config.ts",
    `case "$1" in\n${cases}\n  *) echo "missing $1" >&2; exit 1 ;;\nesac`,
  );
}

export interface T3Fake {
  version: string;
  flag: boolean;
  answers?: boolean;
  /** Polecenie powłoki wykonywane przy odczycie wersji. */
  onVersion?: string;
}

/**
 * Układ jak po instalacji T3: atrapa w katalogu wersji i nakładka `name`, która
 * ją uruchamia. Drugie wywołanie podmienia nakładkę, jak aktualizacja.
 */
export async function t3Wrapped(
  dir: string,
  name: string,
  o: T3Fake,
): Promise<string> {
  const version = `${name}-${o.version}`;
  await Deno.mkdir(`${dir}/wersje/${version}`, { recursive: true });
  const cli = await t3Cli(dir, `wersje/${version}/cli`, o);
  return await script(dir, name, `exec /bin/sh \\\n  ${cli} "$@"`);
}

/**
 * Atrapa CLI T3: `thread send`, `--version` i pomoc. Bez `flag` odrzuca
 * `--no-answer` jak prawdziwe (kod 1, bez czytania stdin). Gdy istnieje plik
 * `<dir>/pytanie`, wątek czeka na odpowiedź: z flagą kod 4, bez flagi wersja
 * od 0.1.16 zapisuje ODPOWIEDŹ. Wysyłki trafiają do `<dir>/wyslane`, każde
 * wywołanie do `<dir>/wywolania`.
 */
export function t3Cli(
  dir: string,
  name: string,
  o: T3Fake,
): Promise<string> {
  return script(
    dir,
    name,
    `echo "${name} $*" >> "${dir}/wywolania"
if [ "$1" = "--version" ]; then echo "t3 v${o.version}"; ${
      o.onVersion ?? ":"
    }; exit 0; fi
case " $* " in
  *" --help "*) echo "Usage: t3 thread send --environment ${
      o.flag ? "--no-answer" : ""
    }"; exit 0 ;;
  *" --no-answer "*)
    ${
      o.flag
        ? `if [ -e "${dir}/pytanie" ]; then cat >/dev/null; echo "Not sent: thread x is waiting for an answer to a question, and --no-answer is set." >&2; exit 4; fi`
        : `echo "USAGE"; echo "ERROR" >&2; echo "  Unrecognized flag: --no-answer in command t3 thread send" >&2; exit 1`
    } ;;
esac
tresc=$(cat)
if [ -e "${dir}/pytanie" ] && ${o.answers ? "true" : "false"}; then
  echo "ODPOWIEDŹ ${name}" >> "${dir}/wyslane"
else
  echo "${name}: $tresc" >> "${dir}/wyslane"
fi
echo '{"delivery":"queued"}'`,
  );
}

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  login: string;
  state: "open" | "closed";
  created: number;
  updated: number;
  labels: string[];
  pull?: boolean;
}

/**
 * Atrapa zgłoszeń Forgejo (tylko odczyt). Zmiany robione jej metodami podbijają
 * `updated_at` zgłoszenia jak prawdziwy serwer; godziny wg `clock.now`.
 */
export class FakeForgejo {
  repoId = 7;
  issues: FakeIssue[] = [];
  comments: {
    id: number;
    issue: number;
    login: string;
    body: string;
    created: number;
    updated: number;
  }[] = [];
  events: { id: number; issue: number; type: string; created: number }[] = [];
  requests: { url: URL; init?: RequestInit }[] = [];
  /** Odpowiedź zamiast zwykłej (błędy) albo zmiana stanu między stronami. */
  intercept?: (url: URL) => Response | undefined | void;
  pageLimit = 50;
  private ids = 1000;

  constructor(readonly clock: { now: number }) {}

  add(number: number, o: Partial<FakeIssue> = {}): FakeIssue {
    const issue: FakeIssue = {
      number,
      title: `Zgłoszenie ${number}`,
      body: `Opis ${number}`,
      login: "osoba",
      state: "open",
      created: this.clock.now,
      updated: this.clock.now,
      labels: [],
      ...o,
    };
    this.issues.push(issue);
    return issue;
  }

  find(number: number): FakeIssue {
    const issue = this.issues.find((i) => i.number === number)!;
    issue.updated = this.clock.now;
    return issue;
  }

  comment(issue: number, body: string, login = "osoba") {
    this.find(issue);
    const now = this.clock.now;
    const row = { issue, login, body, created: now, updated: now };
    this.comments.push({ id: ++this.ids, ...row });
    this.events.push({ id: this.ids, issue, type: "comment", created: now });
    return this.comments.at(-1)!;
  }

  event(issue: number, type: "close" | "reopen" | "label"): void {
    const row = this.find(issue);
    if (type === "label") row.labels.push("etykieta");
    else row.state = type === "close" ? "closed" : "open";
    this.events.push({ id: ++this.ids, issue, type, created: this.clock.now });
  }

  readonly fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input));
    this.requests.push({ url, init });
    return Promise.resolve(this.intercept?.(url) || this.reply(url));
  };

  private reply(url: URL): Response {
    const path = url.pathname.replace("/api/v1/repos/przyklad/projekt", "");
    const q = url.searchParams;
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";
    const headers = { date: new Date(this.clock.now).toUTCString() };
    const site = `${url.origin}/przyklad/projekt`;
    const page = (rows: unknown[], total = true) => {
      const size = Math.min(this.pageLimit, Number(q.get("limit") ?? 30));
      const from = (Number(q.get("page") ?? 1) - 1) * size;
      return Response.json(rows.slice(from, from + size), {
        headers: total
          ? { ...headers, "x-total-count": String(rows.length) }
          : headers,
      });
    };
    const since = Date.parse(q.get("since") ?? "1970-01-01T00:00:00Z");
    if (path === "") {
      return Response.json({ id: this.repoId, has_issues: true }, { headers });
    }
    if (path === "/issues") {
      const rows = this.issues
        .filter((i) => q.get("state") === "all" || i.state === q.get("state"))
        .sort((a, b) => b.created - a.created || b.number - a.number)
        .map((i) => ({
          number: i.number,
          title: i.title,
          body: i.body,
          user: { login: i.login, full_name: "" },
          state: i.state,
          labels: i.labels.map((name) => ({ name })),
          created_at: iso(i.created),
          updated_at: iso(i.updated),
          pull_request: i.pull ? { merged: false } : null,
        }));
      return page(rows);
    }
    if (path === "/issues/comments") {
      return page(
        this.comments.filter((c) => c.updated >= since).map((c) => {
          const pull = this.issues.find((i) => i.number === c.issue)?.pull;
          return {
            id: c.id,
            user: { login: c.login },
            body: c.body,
            issue_url: pull ? "" : `${site}/issues/${c.issue}`,
            pull_request_url: pull ? `${site}/pulls/${c.issue}` : "",
            created_at: iso(c.created),
            updated_at: iso(c.updated),
          };
        }),
      );
    }
    const timeline = /^\/issues\/(\d+)\/timeline$/.exec(path);
    if (timeline) {
      const rows = this.events.filter((e) =>
        e.issue === Number(timeline[1]) && e.created >= since
      ).map((e) => ({
        id: e.id,
        type: e.type,
        user: { login: "osoba" },
        created_at: iso(e.created),
      }));
      // Prawdziwy serwer za końcem osi czasu zwraca `null`.
      return rows.length ? page(rows) : new Response("null", {
        headers: { ...headers, "x-total-count": "0" },
      });
    }
    return new Response("{}", { status: 404 });
  }
}

/** Fikcyjne miejsce i wątek, wspólne dla testów kalendarza i CLI. */
export function sabbathWatch(moment = "poczatek", minutes = 0): string {
  return `
[[czujka]]
nazwa = "${moment}"
watek = "bot-alfa"
strefa = "Europe/Warsaw"
wiadomosc = "Odnotuj ${moment}."

[czujka.zrodlo]
typ = "szabat"
moment = "${moment}"
szerokosc = 50.0
dlugosc = 20.0
przesuniecie = ${minutes > 0 ? "+" : ""}${minutes}
`;
}
