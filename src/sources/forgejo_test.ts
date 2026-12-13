import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { deliveryId, pollRounds } from "../daemon.ts";
import { parseBotFile } from "../config.ts";
import { FakeForgejo } from "../testing/fakes.ts";
import { ConfigError, type Item } from "../types.ts";
import {
  type ForgejoCursor,
  ForgejoSource,
  parseForgejoConfig,
} from "./forgejo.ts";

// Wyłącznie wymyślone wartości.
const TOKEN = "token-testowy-0123456789";
const NOW = Date.parse("2026-07-01T12:00:00Z");
const HOUR = 3_600_000;
const MARK = "<!-- bot-przyklad:";

const CONFIG = { konto: "przyklad.git", repo: "przyklad/projekt" };

function setup(
  raw: Record<string, unknown> = {},
  url = "https://git.example.com",
) {
  const clock = { now: NOW };
  const server = new FakeForgejo(clock);
  const make = (more: Record<string, unknown> = {}) =>
    new ForgejoSource(
      parseForgejoConfig({ ...CONFIG, ...raw, ...more }),
      (key) => Promise.resolve(key.endsWith(".url") ? url : TOKEN),
      server.fetch,
      () => clock.now,
    );
  return { clock, server, make, source: make() };
}

const refs = (items: Item[]) => items.map((i) => i.ref);
const point = (c: unknown) => c as ForgejoCursor;

Deno.test("forgejo: konfiguracja – wymagane pola, typy, nieznane pola", () => {
  const ok = parseForgejoConfig({ ...CONFIG, pomin_autorow: [" Bot "] });
  assertEquals(ok.zmiany, false);
  assertEquals(ok.pomin_autorow, ["bot"]);
  for (
    const bad of [
      { konto: "zły klucz" },
      { repo: "bez-wlasciciela" },
      { repo: "a/b/c" },
      { repo: "a/.." },
      { zmiany: "tak" },
      { pomin_autorow: "bot" },
      { pomin_znaczniki: [""] },
      { pomin_zamkniete: 1 },
      { start_numer: -1 },
      { inne: 1 },
    ]
  ) {
    assertThrows(
      () => parseForgejoConfig({ ...CONFIG, ...bad }),
      ConfigError,
      undefined,
      JSON.stringify(bad),
    );
  }
});

Deno.test("forgejo: rejestr źródeł, klucze konta i host do uprawnień", async () => {
  const [watch] = parseBotFile(
    "alfa",
    `[[czujka]]
nazwa = "zgloszenia"
watek = "w"
co = "3h"
wiadomosc = "x"
[czujka.zrodlo]
typ = "forgejo"
konto = "przyklad.git"
repo = "przyklad/projekt"
`,
    { secret: () => Promise.resolve("https://git.example.com:8443/") },
  );
  assertEquals(watch.secretKeys, [
    "przyklad.git.url",
    "przyklad.git.token",
  ]);
  assertEquals(await watch.source.endpoints(), [
    "git.example.com:8443",
  ]);
});

Deno.test("forgejo: adres tylko https, bez ścieżki i danych logowania", async () => {
  for (
    const url of [
      "http://git.example.com",
      "https://git.example.com/podkatalog",
      "https://a:b@git.example.com",
      "nie adres",
    ]
  ) {
    const { source, server } = setup({}, url);
    await assertRejects(() => source.poll(null, 50), Error, "adres serwera");
    assertEquals(server.requests.length, 0);
  }
});

Deno.test("forgejo: pierwszy przebieg ustala punkt bez historii, potem tylko nowe z linkiem", async () => {
  const { source, server, clock } = setup();
  for (let n = 1; n <= 120; n++) server.add(n, { created: NOW - n * 0 });
  const first = await source.poll(null, 50);
  assertEquals(first.items, []);
  assertEquals(first.notes, []);
  assertEquals(point(first.cursor).lastNumber, 120);
  assertEquals(source.startsNow, true);
  clock.now += HOUR;
  assertEquals((await source.poll(first.cursor, 50)).items, []);
  server.add(121, { title: "Błąd zapisu", labels: ["pilne"] });
  const next = await source.poll(first.cursor, 50);
  assertEquals(refs(next.items), ["#121"]);
  assertEquals(next.items[0].fields, {
    od: "osoba",
    od_adres: "osoba",
    temat: "Błąd zapisu",
    stan: "otwarte",
    etykiety: "pilne",
    data: "2026-07-01T13:00:00.000Z",
    link: "https://git.example.com/przyklad/projekt/issues/121",
  });
  assertEquals(next.items[0].text, "Opis 121");
  assertEquals((await source.poll(next.cursor, 50)).items, []);
  for (const { init, url } of server.requests) {
    assertEquals(init?.method ?? "GET", "GET");
    assertEquals(init?.redirect, "manual");
    assert(!url.href.includes(TOKEN));
    assertEquals(
      (init?.headers as Record<string, string>).authorization,
      `token ${TOKEN}`,
    );
  }
});

Deno.test("forgejo: puste repozytorium – pierwsze zgłoszenie budzi", async () => {
  const { source, server } = setup();
  const first = await source.poll(null, 50);
  server.add(1);
  assertEquals(refs((await source.poll(first.cursor, 50)).items), ["#1"]);
});

Deno.test("forgejo: paginacja – wszystkie nowe rosnąco, porcjami, także przy mniejszej stronie serwera; bez PR-ów", async () => {
  const { source, server } = setup();
  server.add(1);
  const first = await source.poll(null, 50);
  server.pageLimit = 20;
  for (let n = 2; n <= 181; n++) server.add(n, { pull: n % 10 === 0 });
  const seen: string[] = [];
  let cursor = first.cursor;
  let more = true;
  while (more) {
    const r = await source.poll(cursor, 50);
    assert(r.items.length <= 50);
    seen.push(...refs(r.items));
    ({ cursor, more } = r);
  }
  const wanted = [];
  for (let n = 2; n <= 181; n++) if (n % 10) wanted.push(`#${n}`);
  assertEquals(seen, wanted);
  assertEquals((await source.poll(cursor, 50)).items, []);
});

Deno.test("forgejo: lista zmieniona między stronami jest czytana od nowa, nic nie ginie", async () => {
  const { source, server } = setup();
  const first = await source.poll(null, 50);
  for (let n = 1; n <= 120; n++) server.add(n);
  let done = false;
  server.intercept = (url) => {
    if (done || url.searchParams.get("page") !== "2") return;
    done = true;
    // Usunięte zgłoszenie z pierwszej strony przesuwa dalsze.
    server.issues = server.issues.filter((i) => i.number !== 110);
  };
  const r = await source.poll(first.cursor, 200);
  assertEquals(r.items.length, 119);
  assert(refs(r.items).includes("#70"));
  let n = 120;
  server.intercept = (url) => {
    if (url.searchParams.get("page") === "2") server.add(++n);
  };
  await assertRejects(
    () => source.poll(first.cursor, 200),
    Error,
    "zmieniała się w trakcie",
  );
});

Deno.test("forgejo: błędy serwera bez tokena w komunikacie i bez przesunięcia kursora", async () => {
  const { source, server } = setup();
  const first = await source.poll(null, 50);
  for (let n = 1; n <= 60; n++) server.add(n);
  const cases: [Response, string][] = [
    [new Response(TOKEN, { status: 401 }), "odrzucił dostęp (401"],
    [new Response(TOKEN, { status: 403 }), "odrzucił dostęp (403"],
    [new Response(TOKEN, { status: 404 }), "404"],
    [new Response(TOKEN, { status: 429 }), "429"],
    [new Response(TOKEN, { status: 502 }), "odpowiedział 502"],
    [
      new Response(null, {
        status: 301,
        headers: { location: "https://zly.example.org/" },
      }),
      "klucza nie wysłano dalej",
    ],
    [new Response("<html>"), "JSON"],
    [Response.json({ a: 1 }), "nie lista"],
    [
      Response.json([{ title: "bez numeru" }], {
        headers: { "x-total-count": "60" },
      }),
      "bez numeru",
    ],
  ];
  for (const [response, text] of cases) {
    // Awaria dopiero na drugiej stronie: całość do powtórzenia.
    server.intercept = (url) =>
      url.searchParams.get("page") === "2" ? response.clone() : undefined;
    const error = await assertRejects(
      () => source.poll(first.cursor, 200),
      Error,
      text,
    );
    assert(!error.message.includes(TOKEN));
  }
  server.intercept = () => {
    throw new Error(`połączenie ${TOKEN}`);
  };
  const error = await assertRejects(
    () => source.poll(first.cursor, 200),
    Error,
    "błąd połączenia",
  );
  assert(!error.message.includes(TOKEN));
  server.intercept = undefined;
  assertEquals((await source.poll(first.cursor, 200)).items.length, 60);
});

Deno.test("forgejo: wyłączone zgłoszenia to błąd, nie cisza", async () => {
  const { source, server } = setup();
  server.intercept = () => Response.json({ id: 7, has_issues: false });
  await assertRejects(() => source.poll(null, 50), Error, "wyłączone");
});

Deno.test("forgejo: inne repozytorium pod tą samą nazwą – nowy punkt z uwagą; zmiana nazwy bez przerwy", async () => {
  const { source, server } = setup();
  server.add(50);
  const first = await source.poll(null, 50);
  server.repoId = 8;
  server.issues = [];
  server.add(1);
  const r = await source.poll(first.cursor, 50);
  assertEquals(r.items, []);
  assertStringIncludes(r.notes[0], "inny serwer albo repozytorium");
  assertEquals(point(r.cursor).lastNumber, 1);
  assertEquals(point(r.base).notes, r.notes);
  server.add(2);
  // Ponowienie po odrzuconym przebiegu: uwaga zostaje, zgłoszenie nie ginie.
  const again = await source.poll(r.base, 50);
  assertEquals(refs(again.items), ["#2"]);
  assertEquals(again.notes, r.notes);
  assertEquals((await source.poll(again.cursor, 50)).notes, []);
});

Deno.test("forgejo: odzyskiwanie od daty i po uszkodzonym kursorze z uwagą", async () => {
  const { source, server, clock } = setup();
  server.add(1, { created: NOW - 72 * HOUR });
  server.add(2, { created: NOW - 30 * HOUR });
  server.add(3, { created: NOW - 2 * HOUR });
  clock.now = NOW;
  const back = await source.poll(
    { since: new Date(NOW - 48 * HOUR).toISOString() },
    50,
  );
  assertEquals(refs(back.items), ["#2", "#3"]);
  assertStringIncludes(back.notes[0], "Ciągłość przerwana");
  assertEquals(point(back.base).lastNumber, 1);
  const broken = await source.poll({ cos: 1 }, 50);
  assertEquals(refs(broken.items), ["#3"]);
  assertStringIncludes(broken.notes[0], "brak poprawnego zapisanego punktu");
  // Nic nowego od podanej chwili: sam punkt i uwaga.
  const none = await source.poll({ since: new Date(NOW).toISOString() }, 50);
  assertEquals(none.items, []);
  assertEquals(point(none.cursor).lastNumber, 3);
});

Deno.test("forgejo: start_numer – zgłasza wyższe numery; niższy wygrywa z niepotwierdzonym punktem", async () => {
  const { source, make, server } = setup();
  for (let n = 1; n <= 5; n++) server.add(n);
  const from3 = make({ start_numer: 3 });
  assertEquals(from3.startsNow, false);
  assertEquals(refs((await from3.poll(null, 50)).items), ["#4", "#5"]);
  const first = await source.poll(null, 50);
  assertEquals(refs((await from3.poll(first.base, 50)).items), ["#4", "#5"]);
  assertEquals((await from3.poll(first.cursor, 50)).items, []);
});

Deno.test("forgejo: domyślnie zmiany, komentarze i wznowienia nie budzą i nie są czytane", async () => {
  const { source, server, clock } = setup();
  server.add(1);
  const first = await source.poll(null, 50);
  clock.now += HOUR;
  server.find(1).title = "Inny";
  server.comment(1, "uwaga");
  server.event(1, "reopen");
  assertEquals((await source.poll(first.cursor, 50)).items, []);
  assert(server.requests.every((r) => !/comments|timeline/.test(r.url.href)));
});

Deno.test("forgejo: zmiany – treść, komentarz i wznowienie w jednym elemencie na zgłoszenie", async () => {
  const { source, server, clock } = setup({ zmiany: true });
  for (let n = 1; n <= 6; n++) server.add(n);
  server.event(4, "close");
  server.event(5, "close");
  clock.now += HOUR;
  const first = await source.poll(null, 50);
  assertEquals(first.items, []);
  clock.now += HOUR;
  assertEquals((await source.poll(first.cursor, 50)).items, []);
  server.find(1).body = "Nowy opis";
  server.comment(2, "pierwszy", "ala");
  server.comment(2, "drugi", "ola");
  server.event(3, "label");
  server.event(4, "reopen");
  server.comment(4, "wraca");
  server.comment(5, "komentarz w zamkniętym");
  server.event(6, "close");
  server.event(6, "reopen");
  server.add(7);
  server.comment(7, "pod nowym");
  server.add(8, { pull: true });
  server.comment(8, "w PR-ze");
  const r = await source.poll(first.cursor, 50);
  assertEquals(
    r.items.map((i) => [i.ref.replace(/ .*/, ""), i.fields.powod]),
    [
      ["#7", "nowe"],
      ["#1", "zmieniony tytuł albo opis"],
      ["#2", "komentarze: 2 (ala, ola)"],
      ["#4", "wznowione; komentarze: 1 (osoba)"],
      ["#6", "wznowione"],
      // Zapisany w tej samej sekundzie co odczyt: lepiej dwa razy niż wcale.
      ["#7", "komentarze: 1 (osoba)"],
    ],
  );
  assertEquals(r.heading, "Nowe i zmienione zgłoszenia");
  assertStringIncludes(r.items[2].text, "pierwszy\n\ndrugi");
  assertEquals(r.items[1].ref.length < 40, true);
  // Zakładka odczytu nie powtarza wpisów.
  for (const ms of [0, 60_000, 60_000, HOUR]) {
    clock.now += ms;
    const again = await source.poll(r.cursor, 50);
    assertEquals(again.items, [], `po ${ms}`);
    r.cursor = again.cursor;
  }
});

Deno.test("forgejo: zmiany – kolejna zmiana tego samego zgłoszenia to inna dostawa", async () => {
  const { source, server, clock } = setup({ zmiany: true });
  server.add(1);
  let { cursor } = await source.poll(null, 50);
  const ids = new Set<string>();
  for (let i = 0; i < 3; i++) {
    clock.now += HOUR;
    server.comment(1, "to samo");
    const r = await source.poll(cursor, 50);
    assertEquals(r.items.length, 1);
    ids.add(await deliveryId("alfa/x", r));
    cursor = r.cursor;
  }
  assertEquals(ids.size, 3);
});

Deno.test("forgejo: zmiany – wpis z opóźnieniem mieści się w zakładce i budzi raz; edycja komentarza budzi", async () => {
  const { source, server, clock } = setup({ zmiany: true });
  server.add(1);
  const first = await source.poll(null, 50);
  clock.now += HOUR;
  const a = await source.poll(first.cursor, 50);
  // Datowany przed odczytem, widoczny dopiero po nim.
  clock.now -= 30_000;
  const late = server.comment(1, "późny");
  clock.now += HOUR;
  const b = await source.poll(a.cursor, 50);
  assertEquals(b.items.length, 1);
  clock.now += 1000;
  late.body = "poprawiony";
  late.updated = clock.now;
  server.find(1);
  const c = await source.poll(b.cursor, 50);
  assertEquals(c.items.length, 1);
  assertNotEquals(c.items[0].ref, b.items[0].ref);
});

Deno.test("forgejo: własne komentarze i etykiety bota nie budzą (znacznik, autor), cudze tak", async () => {
  const { source, server, clock, make } = setup({
    zmiany: true,
    pomin_znaczniki: [MARK],
    pomin_autorow: ["Bot"],
  });
  server.add(1);
  const first = await source.poll(null, 50);
  clock.now += HOUR;
  server.comment(1, `Wpis bota.\n\n${MARK}abc -->\n`);
  server.comment(1, "Wpis z konta bota", "bot");
  server.event(1, "label");
  server.add(2, { login: "BOT" });
  server.add(3, { body: `Założone przez bota\n${MARK}x -->` });
  const quiet = await source.poll(first.cursor, 50);
  assertEquals(quiet.items, []);
  assertEquals(point(quiet.cursor).lastNumber, 3);
  clock.now += HOUR;
  // Cytat znacznika w środku nie czyni wpisu własnym.
  server.comment(1, `> ${MARK}abc -->\nOdpowiedź człowieka`);
  server.comment(2, "Człowiek pod zgłoszeniem bota");
  const r = await source.poll(quiet.cursor, 50);
  assertEquals(r.items.length, 2);
  // To samo bez pominięć: wpisy bota budziłyby (kontrola atrapy).
  const all = make({ pomin_znaczniki: [], pomin_autorow: [] });
  assertEquals((await all.poll(first.cursor, 50)).items.length, 4);
});

Deno.test("forgejo: komentarz człowieka pod pominiętym nowym zgłoszeniem sprzed odczytu nie ginie", async () => {
  const { source, server, clock } = setup({
    zmiany: true,
    pomin_autorow: ["bot"],
  });
  const first = await source.poll(null, 50);
  clock.now += HOUR;
  server.add(1, { login: "bot" });
  server.add(2);
  clock.now += 60_000;
  server.comment(1, "pytanie");
  server.comment(2, "przeczytany razem z nowym");
  clock.now += HOUR;
  const r = await source.poll(first.cursor, 50);
  assertEquals(r.items.map((i) => i.fields.powod), [
    "nowe",
    "komentarze: 1 (osoba)",
  ]);
  assertStringIncludes(r.items[1].ref, "#1 ");
});

Deno.test("forgejo: pomin_zamkniete – zamknięte przed odczytem nie budzi, wznowione później tak", async () => {
  const { source, server, clock } = setup({
    zmiany: true,
    pomin_zamkniete: true,
  });
  const first = await source.poll(null, 50);
  clock.now += HOUR;
  server.add(1);
  server.event(1, "close");
  const r = await source.poll(first.cursor, 50);
  assertEquals(r.items, []);
  clock.now += HOUR;
  server.event(1, "reopen");
  assertEquals(
    (await source.poll(r.cursor, 50)).items.map((i) => i.fields.powod),
    ["wznowione"],
  );
});

Deno.test("forgejo: awaria odczytu zmian nie wstrzymuje nowych i niczego nie gubi", async () => {
  const { source, server, clock } = setup({ zmiany: true });
  server.add(1);
  const first = await source.poll(null, 50);
  clock.now += HOUR;
  server.comment(1, "ważne");
  server.intercept = (url) =>
    url.pathname.endsWith("/comments")
      ? new Response("", { status: 502 })
      : undefined;
  await assertRejects(() => source.poll(first.cursor, 50), Error, "502");
  server.add(2);
  clock.now += 60_000;
  const partial = await source.poll(first.cursor, 50);
  assertEquals(refs(partial.items), ["#2"]);
  assertStringIncludes(partial.error!, "502");
  clock.now += HOUR;
  server.intercept = undefined;
  const rest = await source.poll(partial.cursor, 50);
  assertEquals(rest.items.map((i) => i.fields.powod), [
    "komentarze: 1 (osoba)",
  ]);
});

Deno.test("forgejo: włączenie zmian w działającej czujce – od teraz, bez zalewu; nowe dochodzą", async () => {
  const { source, make, server, clock } = setup();
  server.add(1);
  const first = await source.poll(null, 50);
  clock.now += HOUR;
  server.comment(1, "stary");
  server.add(2);
  clock.now += HOUR;
  const changes = make({ zmiany: true });
  const r = await changes.poll(first.cursor, 50);
  assertEquals(refs(r.items), ["#2"]);
  clock.now += HOUR;
  server.comment(1, "nowy");
  const next = await changes.poll(r.cursor, 50);
  assertEquals(next.items.length, 1);
  // Wyłączenie zmian nie rusza punktu nowych.
  assertEquals((await source.poll(next.cursor, 50)).items, []);
});

Deno.test("forgejo: odzyskiwanie ze zmianami – komentarze od daty odzyskania", async () => {
  const { source, server, clock } = setup({ zmiany: true });
  clock.now = NOW - 72 * HOUR;
  server.add(1);
  server.comment(1, "dawny");
  clock.now = NOW - 10 * HOUR;
  server.comment(1, "z przerwy");
  clock.now = NOW;
  const r = await source.poll(
    { since: new Date(NOW - 24 * HOUR).toISOString() },
    50,
  );
  assertEquals(r.items.map((i) => i.fields.powod), ["komentarze: 1 (osoba)"]);
  assert(!r.items[0].text.includes("dawny"));
});

Deno.test("forgejo: porcje jednego przebiegu – nowe z wielu porcji i zmiany razem, kursor przez JSON", async () => {
  const { source, server, clock } = setup({ zmiany: true });
  server.add(1);
  const first = await source.poll(null, 50);
  clock.now += HOUR;
  server.comment(1, "x");
  for (let n = 2; n <= 121; n++) server.add(n);
  clock.now += HOUR;
  const r = await pollRounds(
    { source } as never,
    JSON.parse(JSON.stringify(first.cursor)),
  );
  assertEquals(r.error, undefined);
  assertEquals(r.more, false);
  assertEquals(r.items.length, 121);
  assertEquals(r.items.at(-1)!.fields.powod, "komentarze: 1 (osoba)");
});

Deno.test("forgejo: próba (recent) – ostatnie rosnąco, tylko odczyt", async () => {
  const { source, server } = setup();
  for (let n = 1; n <= 80; n++) server.add(n);
  assertEquals(refs(await source.recent(2)), ["#79", "#80"]);
  assertEquals((await source.recent(70)).length, 70);
});
