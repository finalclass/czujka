import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { ImapClient, ImapError, quote } from "./imap.ts";
import { FakeImap, mail } from "./testing/fakes.ts";

async function client(server: FakeImap): Promise<ImapClient> {
  const imap = new ImapClient(server.conn());
  await imap.greeting();
  await imap.login("user@example.com", "haslo");
  return imap;
}

Deno.test("imap: EXAMINE, wyszukiwanie po UID i pobranie literału z wielu odczytów", async () => {
  const server = new FakeImap();
  const raw = mail({ subject: "Zażółć gęślą jaźń" });
  server.add(5, raw);
  server.add(9, mail({}));
  const imap = await client(server);
  assertEquals(await imap.examine("INBOX"), "100");
  assertEquals(await imap.uidsAfter(4), [5, 9]);
  assertEquals(
    await imap.uidsAfter(9),
    [],
    "n:* zwraca ostatni UID; klient go odrzuca",
  );
  assertEquals(await imap.lastUid(), 9);
  const bytes = await imap.fetch(5);
  assertEquals(new TextDecoder().decode(bytes!), raw);
  assertEquals(await imap.fetch(7), null);
  await imap.logout();
  assertEquals(
    server.commands.some((c) => /^(SELECT|STORE|UID STORE)/.test(c)),
    false,
  );
});

Deno.test("imap: odmowa serwera to ImapError bez danych logowania", async () => {
  const server = new FakeImap();
  const imap = await client(server);
  const error = await assertRejects(() => imap.examine("Brak"), ImapError);
  assertEquals(error.message.includes("haslo"), false);
});

Deno.test("imap: quote odrzuca znaki sterujące i cytuje", () => {
  assertEquals(quote('a"b\\c'), '"a\\"b\\\\c"');
  assertThrows(() => quote("a\r\nb"), ImapError);
});
