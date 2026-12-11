import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { parseBotFile } from "../config.ts";
import { pollRounds } from "../daemon.ts";
import { runChain } from "../filters/filter.ts";
import { ConfigError } from "../types.ts";
import {
  normalizeSite,
  parseZulipConfig,
  RESTORE_PAGES,
  type ZulipCursor,
  ZulipSource,
} from "./zulip.ts";

// Wyłącznie wymyślone wartości: serwer, konto i klucz z domeny przykładowej.
const SITE = "https://czat.example.com";
const EMAIL = "bot@example.com";
const KEY = "klucz-testowy-0123456789";
const NOW = Date.parse("2026-07-01T12:00:00Z");

const secrets: Record<string, string> = {
  "przyklad.zulip.site": SITE,
  "przyklad.zulip.email": EMAIL,
  "przyklad.zulip.api_key": KEY,
};
const secret = (key: string) => {
  if (!(key in secrets)) return Promise.reject(new Error(`brak ${key}`));
  return Promise.resolve(secrets[key]);
};

interface Raw {
  id: number;
  type: string;
  display_recipient?: string;
  subject?: string;
  sender_id: number;
  sender_email: string;
  sender_full_name: string;
  content: string;
  timestamp: number;
}

function channel(
  id: number,
  topic: string,
  content = `treść ${id}`,
  sender = 11,
  name = "kanal-testowy",
): Raw {
  return {
    id,
    type: "stream",
    display_recipient: name,
    subject: topic,
    sender_id: sender,
    sender_email: `osoba${sender}@example.com`,
    sender_full_name: `Osoba ${sender}`,
    content,
    timestamp: NOW / 1000 - 3600 + id,
  };
}

function dm(id: number, sender: number, content = `prywatna ${id}`): Raw {
  return {
    id,
    type: "private",
    sender_id: sender,
    sender_email: `osoba${sender}@example.com`,
    sender_full_name: `Osoba ${sender}`,
    content,
    timestamp: NOW / 1000 - 3600 + id,
  };
}

interface Server {
  messages: Raw[];
  requests: { url: URL; init?: RequestInit }[];
  reply?: (url: URL) => Response | undefined;
  fetch: typeof fetch;
}

/** Atrapa `GET /api/v1/messages` z kotwicą, stronami i zawężeniem. */
function server(messages: Raw[] = []): Server {
  const s: Server = {
    messages,
    requests: [],
    fetch: (input, init) => {
      const url = new URL(String(input));
      s.requests.push({ url, init });
      const forced = s.reply?.(url);
      if (forced) return Promise.resolve(forced);
      const narrow = JSON.parse(url.searchParams.get("narrow") ?? "[]") as {
        operator: string;
        operand: string | number;
      }[];
      // Jak starszy serwer (sprzed 7.0): bez „channel” i „is:dm”.
      if (
        narrow.some((n) =>
          n.operator === "channel" ||
          (n.operator === "is" && n.operand === "dm")
        )
      ) {
        return Promise.resolve(
          Response.json({ result: "error", code: "BAD_REQUEST" }, {
            status: 400,
          }),
        );
      }
      const visible = s.messages.filter((m) =>
        narrow.every(({ operator, operand }) =>
          operator === "stream"
            ? m.display_recipient === operand
            : operator === "topic"
            ? m.subject === operand
            : operator === "is"
            ? m.type === "private"
            : operator === "sender"
            ? m.sender_id === operand
            : true
        )
      ).sort((a, b) => a.id - b.id);
      const rawAnchor = url.searchParams.get("anchor")!;
      const anchor = rawAnchor === "newest"
        ? Number.MAX_SAFE_INTEGER
        : Number(rawAnchor);
      const include = url.searchParams.get("include_anchor") !== "false";
      const before = Number(url.searchParams.get("num_before"));
      const after = Number(url.searchParams.get("num_after"));
      const older = visible.filter((m) =>
        m.id < anchor || (include && m.id === anchor)
      );
      const newer = visible.filter((m) => m.id > anchor);
      const page = [
        ...(before ? older.slice(-before) : []),
        ...newer.slice(0, after),
      ];
      return Promise.resolve(
        Response.json({
          result: "success",
          messages: page,
          found_newest: newer.length <= after,
          found_oldest: older.length <= before,
          history_limited: false,
        }),
      );
    },
  };
  return s;
}

function source(raw: Record<string, unknown>, srv: Server) {
  return new ZulipSource(
    parseZulipConfig({ typ: "zulip", konto: "przyklad.zulip", ...raw }),
    secret,
    srv.fetch,
    () => NOW,
  );
}

Deno.test("zulip: konfiguracja – kanał albo prywatne, poprawne pola", () => {
  const bad: Record<string, unknown>[] = [
    {},
    { kanal: "a", prywatne_od: [1] },
    { prywatne_od: [] },
    { prywatne_od: ["1"] },
    { prywatne_od: [0] },
    { prywatne_od: [1], temat: "x" },
    { prywatne_od: [1], pomin_tematy: ["x"] },
    { kanal: "a", start_id: -1 },
    { kanal: "a", pomin_nadawcow: [""] },
    { kanal: "a", nieznane: 1 },
    { kanal: "" },
  ];
  for (const raw of bad) {
    assertThrows(
      () => parseZulipConfig({ typ: "zulip", konto: "przyklad.zulip", ...raw }),
      ConfigError,
    );
  }
  assertThrows(
    () => parseZulipConfig({ typ: "zulip", konto: "zle konto", kanal: "a" }),
    ConfigError,
    "konto",
  );
  const ok = parseZulipConfig({
    typ: "zulip",
    konto: "przyklad.zulip",
    prywatne_od: [30, 20, 30],
    pomin_nadawcow: ["Ktos@Example.com", 7],
  });
  assertEquals(ok.prywatne_od, [20, 30]);
  assertEquals(ok.pomin_nadawcow, ["ktos@example.com", "7"]);
  assertEquals(normalizeSite("https://czat.example.com/").origin, SITE);
  for (
    const site of [
      "http://czat.example.com",
      "https://a:b@czat.example.com",
      "https://czat.example.com/sciezka",
      "nie-adres",
    ]
  ) {
    assertThrows(() => normalizeSite(site));
  }
});

Deno.test("zulip: pierwszy przebieg od teraz, potem tylko nowe", async () => {
  const srv = server([channel(10, "a"), channel(11, "b")]);
  const src = source({ kanal: "kanal-testowy" }, srv);
  assertEquals(await src.endpoints(), ["czat.example.com:443"]);
  const first = await src.poll(null, 50);
  assertEquals(first.items, []);
  assertEquals((first.cursor as ZulipCursor).lastId, 11);
  assertEquals((first.base as ZulipCursor).unconfirmed, true);
  srv.messages.push(channel(12, "c"), channel(13, "d", "inna", 12, "inny"));
  const second = await src.poll(first.cursor, 50);
  assertEquals(second.items.map((i) => i.ref), ["wiadomość 12"]);
  const item = second.items[0];
  assertEquals(item.fields.od, "Osoba 11");
  assertEquals(item.fields.kanal, "kanal-testowy");
  assertEquals(item.fields.temat, "c");
  assertEquals(item.fields.link, `${SITE}/#narrow/id/12`);
  assertEquals(item.text, "treść 12");
  assertEquals(second.origin?.kind, "zulip");
  // W stanie tylko liczby i skrót: bez adresu serwera, konta i klucza.
  const saved = JSON.stringify([first.cursor, first.base, second.cursor]);
  for (const text of [KEY, EMAIL, "czat.example.com"]) {
    assert(!saved.includes(text));
  }
  // Zapytania tylko do odczytu, z kluczem w nagłówku (nie w adresie).
  for (const { url, init } of srv.requests) {
    assertEquals(url.pathname, "/api/v1/messages");
    assertEquals(init?.method ?? "GET", "GET");
    assertEquals(init?.redirect, "manual");
    assert(!url.href.includes(KEY));
    assertStringIncludes(
      new Headers(init?.headers).get("authorization") ?? "",
      "Basic ",
    );
  }
});

Deno.test("zulip: start_id wygrywa z niezatwierdzonym punktem", async () => {
  const srv = server([channel(5, "a"), channel(6, "b"), channel(7, "c")]);
  const src = source({ kanal: "kanal-testowy", start_id: 5 }, srv);
  const first = await src.poll(null, 50);
  assertEquals(first.items.map((i) => i.ref), ["wiadomość 6", "wiadomość 7"]);
  // Punkt ustalony bez start_id (np. przebieg odrzucony), potem start_id niżej.
  const later = source({ kanal: "kanal-testowy" }, srv);
  const base = (await later.poll(null, 50)).base;
  const again = await source({ kanal: "kanal-testowy", start_id: 5 }, srv)
    .poll(base, 50);
  assertEquals(again.items.map((i) => i.ref), ["wiadomość 6", "wiadomość 7"]);
});

Deno.test("zulip: temat, wykluczenia i własne wiadomości", async () => {
  const srv = server([channel(1, "start")]);
  const src = source({
    kanal: "kanal-testowy",
    temat: "Wdrożenia",
    pomin_nadawcow: ["osoba13@example.com", 14],
  }, srv);
  const point = (await src.poll(null, 50)).cursor;
  srv.messages.push(
    channel(2, "Wdrożenia"),
    channel(3, "Wdrożenia", "x", 13),
    channel(4, "Wdrożenia", "x", 14),
    { ...channel(5, "Wdrożenia"), sender_email: EMAIL },
  );
  const result = await src.poll(point, 50);
  assertEquals(result.items.map((i) => i.ref), ["wiadomość 2"]);
  assertEquals((result.cursor as ZulipCursor).lastId, 5);

  const all = source({
    kanal: "kanal-testowy",
    pomin_tematy: ["rutyna"],
  }, srv);
  const p2 = (await all.poll(null, 50)).cursor;
  srv.messages.push(
    channel(6, "✔ Rutyna"),
    channel(7, "RUTYNA"),
    channel(8, "inne"),
  );
  const r2 = await all.poll(p2, 50);
  assertEquals(r2.items.map((i) => i.ref), ["wiadomość 8"]);
  assertEquals((r2.cursor as ZulipCursor).lastId, 8);
});

Deno.test("zulip: wiadomości bezpośrednie tylko od wskazanych", async () => {
  const srv = server([dm(1, 20)]);
  const src = source({ prywatne_od: [20, 21] }, srv);
  const point = (await src.poll(null, 50)).cursor;
  srv.messages.push(dm(2, 20), dm(3, 22), dm(4, 21), channel(5, "x"));
  const result = await src.poll(point, 50);
  assertEquals(result.items.map((i) => i.ref), [
    "wiadomość 2",
    "wiadomość 4",
  ]);
  assertEquals(result.items[0].fields.rozmowa, "wiadomość bezpośrednia");
  const narrow = srv.requests.at(-1)!.url.searchParams.get("narrow")!;
  assertEquals(JSON.parse(narrow), [{ operator: "is", operand: "private" }]);

  const one = source({ prywatne_od: [20] }, srv);
  await one.poll(null, 50);
  assertEquals(
    JSON.parse(srv.requests.at(-1)!.url.searchParams.get("narrow")!),
    [{ operator: "is", operand: "private" }, {
      operator: "sender",
      operand: 20,
    }],
  );
});

Deno.test("zulip: błędy serwera bez sekretów w komunikatach", async () => {
  const srv = server([channel(1, "a")]);
  const src = source({ kanal: "kanal-testowy" }, srv);
  const cases: [Response, string][] = [
    [new Response("{}", { status: 429 }), "429"],
    [Response.json({ result: "error", code: "RATE_LIMIT_HIT" }), "429"],
    [new Response("{}", { status: 401 }), "uwierzytelnienie"],
    [
      new Response(null, {
        status: 302,
        headers: { location: "https://inny.example.org" },
      }),
      "przekierował",
    ],
    [
      Response.json({ result: "error", code: "BAD_REQUEST", msg: KEY }, {
        status: 400,
      }),
      "400 BAD_REQUEST",
    ],
  ];
  for (const [response, text] of cases) {
    srv.reply = () => response;
    const error = await assertRejects(() => src.poll(null, 50));
    const msg = (error as Error).message;
    assertStringIncludes(msg, text);
    assert(!msg.includes(KEY));
  }
  srv.reply = undefined;
  secrets["przyklad.zulip.site"] = "http://czat.example.com";
  try {
    await assertRejects(() => src.poll(null, 50), Error, "https");
  } finally {
    secrets["przyklad.zulip.site"] = SITE;
  }
});

Deno.test("zulip: lawina – porcje, more i filtr słów", async () => {
  const srv = server([channel(1, "a")]);
  const toml = `
[[czujka]]
nazwa = "kanal"
watek = "bot-00000000-0000-0000-0000-000000000000"
co = "5m"
wiadomosc = "Sprawdź."

[czujka.zrodlo]
typ = "zulip"
konto = "przyklad.zulip"
kanal = "kanal-testowy"

[[czujka.filtr]]
typ = "slowa"
slowa = ["awaria"]
`;
  const [watch] = parseBotFile("przyklad", toml, {
    secret,
    fetch: srv.fetch,
    now: () => NOW,
  });
  const point = (await watch.source.poll(null, 50)).cursor;
  for (let id = 2; id <= 130; id++) {
    srv.messages.push(
      channel(id, "t", id % 40 === 0 ? "Awaria serwera" : "nic"),
    );
  }
  const page = await watch.source.poll(point, 50);
  assertEquals(page.items.length, 50);
  assert(page.more);
  const all = await pollRounds(watch, point);
  assertEquals(all.items.length, 129);
  assert(!all.more);
  const hits = [];
  for (const item of all.items) {
    if ((await runChain(watch.filters, item)).pass) hits.push(item.ref);
  }
  assertEquals(hits, ["wiadomość 40", "wiadomość 80", "wiadomość 120"]);
});

Deno.test("zulip: zmiana kanału i odzyskiwanie po utracie stanu", async () => {
  const srv = server([channel(1, "a"), channel(2, "a", "x", 11, "inny")]);
  const a = source({ kanal: "kanal-testowy" }, srv);
  const point = (await a.poll(null, 50)).cursor;
  const b = source({ kanal: "inny" }, srv);
  const moved = await b.poll(point, 50);
  assertEquals(moved.items, []);
  assertStringIncludes(moved.notes.join(" "), "inny serwer, konto, kanał");
  assertEquals((moved.cursor as ZulipCursor).lastId, 2);

  // Odtworzony stan: nadrabia od podanej chwili.
  const old = channel(3, "a");
  old.timestamp = NOW / 1000 - 7200;
  srv.messages.push(old, channel(4, "a"), channel(5, "a"));
  const since = new Date(NOW - 5400_000).toISOString();
  const restored = await a.poll({ since }, 50);
  assertEquals(restored.items.map((i) => i.ref), [
    "wiadomość 4",
    "wiadomość 5",
  ]);
  assertStringIncludes(restored.notes.join(" "), "Ciągłość przerwana");
  assertEquals((restored.base as ZulipCursor).lastId, 3);

  // Zbyt długa historia: nadrabia ograniczoną liczbę i mówi o tym.
  const many = server();
  for (let id = 1; id <= RESTORE_PAGES * 100 + 50; id++) {
    many.messages.push(channel(id, "a"));
  }
  const big = source({ kanal: "kanal-testowy" }, many);
  const r = await big.poll({ since: "2000-01-01T00:00:00Z" }, 50);
  assertStringIncludes(r.notes.join(" "), "starsze sprawdź ręcznie");
  assertEquals((r.base as ZulipCursor).lastId, 50);
});

Deno.test("zulip: recent pokazuje ostatnie wiadomości z zakresu", async () => {
  const srv = server([channel(1, "a"), dm(2, 20), channel(3, "b")]);
  const items = await source({ kanal: "kanal-testowy" }, srv).recent(5);
  assertEquals(items.map((i) => i.ref), ["wiadomość 1", "wiadomość 3"]);
});
