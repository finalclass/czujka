import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  type MailCursor,
  MailSource,
  parseMailConfig,
  TIMEOUTS,
} from "./mail.ts";
import { ConfigError } from "../types.ts";
import { rememberSecret } from "../secrets.ts";
import { FakeImap, mail } from "../testing/fakes.ts";
import { formatMessage, formatOrigin } from "../message.ts";

const values: Record<string, string> = {
  "przyklad.mail.user": "user@example.com",
  "przyklad.mail.app_password": "haslo-aplikacji",
  "przyklad.mail.imap_host": "imap.example.com",
  "przyklad.mail.imap_port": "993",
};
// Każde konto dostaje te same zmyślone dane (liczy się tylko końcówka klucza).
const secret = (key: string) => {
  const own = `przyklad.mail.${key.split(".").pop()}`;
  return own in values
    ? Promise.resolve(values[own])
    : Promise.reject(new Error(`Brak klucza ${key}`));
};

function source(
  server: FakeImap,
  extra: Record<string, unknown> = {},
  timeouts = TIMEOUTS,
) {
  const hosts: string[] = [];
  const src = new MailSource(
    parseMailConfig({ typ: "poczta", konto: "przyklad.mail", ...extra }),
    secret,
    (host, port) => {
      hosts.push(`${host}:${port}`);
      return Promise.resolve(server.conn());
    },
    timeouts,
    () => NOW,
  );
  return { src, hosts };
}

const NOW = Date.parse("2026-12-10T12:00:00Z");
const cursorOf = (r: { cursor: unknown }) => r.cursor as MailCursor;

Deno.test("poczta: pierwszy przebieg ustawia punkt startowy, potem tylko nowe maile", async () => {
  const server = new FakeImap();
  server.add(10, mail({ subject: "Stary" }));
  const { src, hosts } = source(server);
  const first = await src.poll(undefined, 50);
  assertEquals(first.items, []);
  assertEquals(first.notes, []);
  const c = cursorOf(first);
  assertEquals([c.uidvalidity, c.uid, c.checked], [
    "100",
    10,
    "2026-12-10T12:00:00.000Z",
  ]);
  assert(/^[0-9a-f]{16}$/.test(c.mailbox), "skrót, nie jawny adres");
  assertEquals(hosts, ["imap.example.com:993"]);
  assertEquals(await src.endpoints(), ["imap.example.com:993"]);

  server.add(
    11,
    mail({
      subject: "Nowy",
      from: "Parafia <Biuro@Parafia.example>",
      body: "treść",
    }),
  );
  const second = await src.poll(first.cursor, 50);
  assertEquals(second.items.length, 1);
  const it = second.items[0];
  assertEquals(it.ref, "UID 11");
  assertEquals(it.fields.temat, "Nowy");
  assertEquals(it.fields.od_adres, "biuro@parafia.example");
  assertEquals(it.text.trim(), "treść");
  assertEquals(it.incomplete, undefined);
  assertEquals(
    formatOrigin(second.origin!),
    "poczta: konto przyklad.mail, UIDVALIDITY 100, folder INBOX",
  );
  assertEquals(cursorOf(second).uid, 11);
  assertEquals(cursorOf(second).seen.length, 1);
  assertEquals((await src.poll(second.cursor, 50)).items, []);
  assert(!server.commands.some((c) => /SELECT|STORE/.test(c)), "tylko odczyt");
});

Deno.test("poczta: start_uid, limit i more", async () => {
  const server = new FakeImap();
  for (let uid = 1; uid <= 5; uid++) {
    server.add(uid, mail({ subject: `M${uid}` }));
  }
  const { src } = source(server, { start_uid: 2, start_uidvalidity: 100 });
  const page = await src.poll(undefined, 2);
  assertEquals(page.items.map((i) => i.ref), ["UID 3", "UID 4"]);
  assert(page.more);
  const rest = await src.poll(page.cursor, 2);
  assertEquals(rest.items.map((i) => i.ref), ["UID 5"]);
  assertEquals(rest.more, false);
});

Deno.test("poczta: nowe UIDVALIDITY – uwaga i nadrabianie bez powtórek po Message-ID", async () => {
  const server = new FakeImap();
  const { src } = source(server);
  const start = await src.poll(undefined, 50);
  server.add(1, mail({ subject: "A", id: "a" }));
  server.add(2, mail({ subject: "B", id: "b" }));
  const seen = await src.poll(start.cursor, 50);
  assertEquals(seen.items.length, 2);
  // Serwer przenumerował folder; C przyszło w czasie przerwy.
  server.messages.clear();
  server.uidvalidity = "200";
  server.add(10, mail({ subject: "A", id: "a" }));
  server.add(11, mail({ subject: "B", id: "b" }));
  server.add(12, mail({ subject: "C", id: "c" }));
  const result = await src.poll(seen.cursor, 50);
  assertEquals(result.items.map((i) => i.fields.temat), ["C"]);
  assertEquals(result.notes.length, 1);
  assert(result.notes[0].startsWith("Ciągłość przerwana"), result.notes[0]);
  assert(server.commands.includes("UID SEARCH SINCE 9-Dec-2026"));
  assertEquals(cursorOf(result).uidvalidity, "200");
  assertEquals(cursorOf(result).uid, 12);
});

Deno.test("poczta: inna skrzynka (zmiana konta lub folderu) – uwaga i nowy punkt startowy", async () => {
  const server = new FakeImap();
  server.add(3, mail({}));
  const { src } = source(server, { folder: "Archiwum" });
  const old = {
    ...(await source(server).src.poll(undefined, 5)).cursor as MailCursor,
  };
  const result = await src.poll(old, 50);
  assertEquals(result.items, []);
  assertEquals(result.notes.length, 1);
  assertStringIncludes(result.notes[0], "inną skrzynkę lub folder");
  assert(cursorOf(result).mailbox !== old.mailbox);
  assertEquals(cursorOf(result).uid, 3);
});

Deno.test("poczta: utracony albo nieczytelny kursor – uwaga i nadrabianie, nigdy cichy reset", async () => {
  const server = new FakeImap();
  server.add(4, mail({ subject: "W przerwie" }));
  const { src } = source(server);
  const cases: [unknown, string, string][] = [
    [
      { since: "2026-12-03T12:00:00Z" },
      "stan czujki był uszkodzony",
      "UID SEARCH SINCE 3-Dec-2026",
    ],
    [
      { uid: "zły" },
      "brak poprawnego zapisanego punktu",
      "UID SEARCH SINCE 9-Dec-2026",
    ],
  ];
  for (const [cursor, reason, search] of cases) {
    const result = await src.poll(cursor, 50);
    assertEquals(result.items.map((i) => i.fields.temat), ["W przerwie"]);
    assertStringIncludes(result.notes[0], reason);
    assertStringIncludes(result.notes[0], "zgłoszone już wcześniej");
    assert(server.commands.includes(search), search);
  }
});

Deno.test("poczta: zła encja HTML nie blokuje skrzynki", async () => {
  const server = new FakeImap();
  const { src } = source(server);
  const start = await src.poll(undefined, 5);
  server.add(
    1,
    mail({
      subject: "HTML",
      extra: "Content-Type: text/html; charset=utf-8",
      body: "<p>a &#99999999; b &#xD800; c &#x41;</p>",
    }),
  );
  const result = await src.poll(start.cursor, 5);
  assertEquals(result.items[0].text, "a &#99999999; b &#xD800; c A");
});

Deno.test("poczta: treść ponad limit oznaczona jako niepełna", async () => {
  const server = new FakeImap();
  const { src } = source(server);
  const start = await src.poll(undefined, 5);
  server.add(1, mail({ body: "x".repeat(100_100) }));
  const result = await src.poll(start.cursor, 5);
  assertEquals(result.items[0].incomplete, true);
});

Deno.test("poczta: zawieszony serwer – limit czasu na mail, ukończona część porcji zatwierdzona", async () => {
  const server = new FakeImap();
  const fast = { connect: 200, login: 200, command: 200, mail: 200 };
  const { src } = source(server, {}, fast);
  const start = await src.poll(undefined, 5);
  server.add(1, mail({ subject: "Jeden" }));
  server.add(2, mail({ subject: "Dwa" }));
  server.hang.add(2);
  const result = await src.poll(start.cursor, 5);
  assertEquals(result.items.map((i) => i.fields.temat), ["Jeden"]);
  assertEquals(cursorOf(result).uid, 1);
  assert(result.more);
  assertStringIncludes(result.error!, "Przekroczono czas");
  // Pierwszy mail porcji wisi: nic nie ukończono, więc błąd.
  await assertRejects(
    () => src.poll(result.cursor, 5),
    Error,
    "Przekroczono czas",
  );
  const never = new MailSource(
    parseMailConfig({ typ: "poczta", konto: "przyklad.mail" }),
    secret,
    () => new Promise(() => {}),
    fast,
  );
  await assertRejects(() => never.poll(undefined, 5), Error, "łączenia");
});

Deno.test("poczta: recent nie zmienia kursora, błędy nie zawierają hasła", async () => {
  const server = new FakeImap();
  for (let uid = 1; uid <= 4; uid++) {
    server.add(uid, mail({ subject: `M${uid}` }));
  }
  const { src } = source(server);
  assertEquals((await src.recent(2)).map((i) => i.fields.temat), ["M3", "M4"]);
  const broken = new MailSource(
    parseMailConfig({ typ: "poczta", konto: "przyklad.mail", folder: "Brak" }),
    secret,
    () => Promise.resolve(new FakeImapRejectingExamine().conn()),
  );
  const error = await assertRejects(() => broken.poll(undefined, 5));
  assert(!(error as Error).message.includes("haslo-aplikacji"));
});

class FakeImapRejectingExamine extends FakeImap {
  override conn() {
    const inner = super.conn();
    return {
      ...inner,
      write: (data: Uint8Array) => {
        const text = new TextDecoder().decode(data).replace(
          "EXAMINE",
          "NIEZNANE",
        );
        return inner.write(new TextEncoder().encode(text));
      },
    };
  }
}

Deno.test("poczta: walidacja konfiguracji", () => {
  assertThrows(() => parseMailConfig({ typ: "poczta" }), ConfigError, "konto");
  assertThrows(
    () => parseMailConfig({ typ: "poczta", konto: "a.b", folderr: "x" }),
    ConfigError,
    "nieznane pole",
  );
  assertThrows(
    () => parseMailConfig({ typ: "poczta", konto: "a.b", start_uid: -1 }),
    ConfigError,
  );
  assertEquals(
    parseMailConfig({ typ: "poczta", konto: "a.b" }).folder,
    "INBOX",
  );
});

Deno.test("poczta: dwa różne maile z tym samym Message-ID w zwykłym przebiegu – oba zgłoszone", async () => {
  const server = new FakeImap();
  const { src } = source(server);
  const start = await src.poll(undefined, 50);
  server.add(1, mail({ subject: "Pierwszy", id: "to-samo" }));
  const one = await src.poll(start.cursor, 50);
  server.add(2, mail({ subject: "Drugi", id: "to-samo" }));
  server.add(3, mail({ subject: "Trzeci", id: "to-samo" }));
  const two = await src.poll(one.cursor, 50);
  assertEquals(one.items.map((i) => i.fields.temat), ["Pierwszy"]);
  assertEquals(two.items.map((i) => i.fields.temat), ["Drugi", "Trzeci"]);
});

Deno.test("poczta: nadrabianie – granica ustalona przed SEARCH SINCE, mail z tej chwili nie ginie", async () => {
  const server = new FakeImap();
  const { src } = source(server);
  server.add(1, mail({ subject: "A", id: "a" }));
  const start = await src.poll(undefined, 50);
  server.uidvalidity = "200";
  server.since = [];
  server.afterSince = () => server.add(2, mail({ subject: "W trakcie" }));
  const result = await src.poll(start.cursor, 50);
  assertEquals(result.items.map((i) => i.fields.temat), ["W trakcie"]);
  assertEquals(cursorOf(result).uid, 2);
});

Deno.test("poczta: nadrabianie pomija po Message-ID tylko do granicy, potem liczy się UID", async () => {
  const server = new FakeImap();
  const { src } = source(server);
  const start = await src.poll(undefined, 50);
  server.add(1, mail({ subject: "A", id: "a" }));
  const seen = await src.poll(start.cursor, 50);
  server.messages.clear();
  server.uidvalidity = "200";
  server.add(10, mail({ subject: "A", id: "a" }));
  server.add(11, mail({ subject: "B" }));
  const page = await src.poll(seen.cursor, 1);
  assertEquals(page.items, [], "A już zgłoszony");
  assertEquals(cursorOf(page).catchUp?.until, 11);
  const rest = await src.poll(page.cursor, 50);
  assertEquals(rest.items.map((i) => i.fields.temat), ["B"]);
  assertEquals(cursorOf(rest).catchUp, undefined);
  server.add(12, mail({ subject: "A znowu", id: "a" }));
  const after = await src.poll(rest.cursor, 50);
  assertEquals(after.items.map((i) => i.fields.temat), ["A znowu"]);
});

Deno.test("poczta: zmiana portu to inna skrzynka", async () => {
  const server = new FakeImap();
  const { src } = source(server);
  const start = await src.poll(undefined, 50);
  values["przyklad.mail.imap_port"] = "1993";
  try {
    const result = await src.poll(start.cursor, 50);
    assertStringIncludes(result.notes[0], "inną skrzynkę lub folder");
  } finally {
    values["przyklad.mail.imap_port"] = "993";
  }
});

Deno.test("poczta: długa nazwa folderu nie wycina UIDVALIDITY z wybudzenia", async () => {
  const server = new FakeImap();
  const { src } = source(server, { folder: "F".repeat(300) });
  const result = await src.poll(undefined, 50);
  const text = formatMessage({
    watchId: "a/b",
    deliveryId: "x",
    instruction: "",
    origin: result.origin,
    matches: [],
    notes: [],
  });
  assertStringIncludes(
    text,
    "konto przyklad.mail, UIDVALIDITY 100, folder FFF",
  );
});

Deno.test("poczta: długie konto i folder skracane osobno, z wielokropkiem; UIDVALIDITY w całości", async () => {
  const server = new FakeImap();
  server.uidvalidity = "4294967295";
  const konto = "k".repeat(150) + ".mail";
  const folder = "Archiwum/" + "F".repeat(250) + "/KONIEC";
  const { src } = source(server, { konto, folder });
  const result = await src.poll(undefined, 50);
  const line = formatMessage({
    watchId: "a/b",
    deliveryId: "x",
    instruction: "",
    origin: result.origin,
    matches: [],
    notes: [],
  }).split("\n").find((l) => l.startsWith("Źródło:"))!;
  assertStringIncludes(line, ", UIDVALIDITY 4294967295, folder Archiwum/FF");
  assertStringIncludes(line, "…, UIDVALIDITY");
  assert(line.endsWith("…"), line);
  // Pełne wartości są w opisie czujki (dziennik, `czujka status`).
  assertStringIncludes(src.description, folder);
  assertStringIncludes(src.description, konto);
});

Deno.test("poczta: nadrabianie – dwa różne maile z tym samym, nowym Message-ID zgłoszone oba (także w osobnych porcjach)", async () => {
  for (const limit of [50, 1]) {
    const server = new FakeImap();
    const { src } = source(server);
    const start = await src.poll(undefined, 50);
    server.add(1, mail({ subject: "Stary", id: "stary" }));
    const before = await src.poll(start.cursor, 50);
    server.messages.clear();
    server.uidvalidity = "200";
    server.add(10, mail({ subject: "Stary", id: "stary" }));
    server.add(11, mail({ subject: "Pierwszy", id: "nowe" }));
    server.add(12, mail({ subject: "Drugi", id: "nowe" }));
    const got: string[] = [];
    let cursor = before.cursor;
    for (let i = 0; i < 5; i++) {
      const r = await src.poll(cursor, limit);
      got.push(...r.items.map((it) => it.fields.temat));
      cursor = r.cursor;
      if (!r.more) break;
    }
    assertEquals(got, ["Pierwszy", "Drugi"], `porcja ${limit}`);
    assertEquals((cursor as { uid: number }).uid, 12);
  }
});

Deno.test("poczta: punkt ustalony w odrzuconym przebiegu (base) – ponowienie nie przesuwa go i zgłasza jego notatki", async () => {
  const server = new FakeImap();
  server.add(3, mail({}));
  const { src } = source(server, { folder: "Archiwum" });
  const old = (await source(server).src.poll(undefined, 5)).cursor;
  const first = await src.poll(old, 50);
  const base = first.base as MailCursor;
  assertEquals(base.uid, 3);
  assertEquals(base.notes?.length, 1);
  // Wynik odrzucony, w oknie przychodzi mail; ponowienie od zapisanego punktu.
  server.add(4, mail({ subject: "W oknie" }));
  const again = await src.poll(base, 50);
  assertEquals(again.items.map((i) => i.fields.temat), ["W oknie"]);
  assertStringIncludes(again.notes.join("\n"), "inną skrzynkę lub folder");
  assertEquals(cursorOf(again).notes, undefined, "notatka zgłoszona raz");
  assertEquals(again.base, undefined, "zwykły przebieg nie ustala punktu");
});

Deno.test("poczta: pusty SEARCH SINCE – base z granicą i uwagą, ponowienie od tej granicy", async () => {
  const server = new FakeImap();
  server.add(4, mail({}));
  server.since = [];
  const { src } = source(server);
  const first = await src.poll({ since: "2026-12-03T12:00:00Z" }, 50);
  const base = first.base as MailCursor;
  assert(base, "punkt nadrabiania przetrwa odrzucenie");
  assertEquals(base.uid, 4);
  assertEquals(base.catchUp, undefined);
  assertStringIncludes(base.notes!.join(), "Ciągłość przerwana");
  // Wynik odrzucony, w oknie przychodzi mail: ponowienie od granicy, z uwagą.
  server.add(5, mail({ subject: "W oknie" }));
  const again = await src.poll(base, 50);
  assertEquals(again.items.map((i) => i.fields.temat), ["W oknie"]);
  assertStringIncludes(again.notes.join(), "Ciągłość przerwana");
});

Deno.test("poczta: graniczny UID usunięty między porcjami – nadrabianie się kończy", async () => {
  const server = new FakeImap();
  for (const uid of [1, 2, 3]) server.add(uid, mail({}));
  const { src } = source(server);
  const page = await src.poll({ since: "2026-12-03T12:00:00Z" }, 2);
  assertEquals(cursorOf(page).catchUp?.until, 3);
  server.messages.delete(3);
  const rest = await src.poll(page.cursor, 2);
  assertEquals(rest.items, []);
  assertEquals(cursorOf(rest).catchUp, undefined, "zakres wyczerpany");
});

Deno.test("poczta: uwagi zapisywane w kursorze (base) są maskowane", async () => {
  const server = new FakeImap();
  server.add(1, mail({}));
  const { src } = source(server, { folder: "Skrzynka sekret-uwag-42" });
  const start = await src.poll(undefined, 50);
  rememberSecret("sekret-uwag-42");
  server.uidvalidity = "999";
  const result = await src.poll(start.cursor, 50);
  const notes = (result.base as MailCursor).notes!;
  assertStringIncludes(notes.join(), "nowe UIDVALIDITY");
  assert(!JSON.stringify(result.base).includes("sekret-uwag-42"));
});
