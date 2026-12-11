import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { MailSource, parseMailConfig } from "./mail.ts";
import { ConfigError } from "../types.ts";
import { FakeImap, mail } from "../testing/fakes.ts";

const values: Record<string, string> = {
  "przyklad.mail.user": "user@example.com",
  "przyklad.mail.app_password": "haslo-aplikacji",
  "przyklad.mail.imap_host": "imap.example.com",
  "przyklad.mail.imap_port": "993",
};
const secret = (key: string) =>
  key in values
    ? Promise.resolve(values[key])
    : Promise.reject(new Error(`Brak klucza ${key}`));

function source(server: FakeImap, extra: Record<string, unknown> = {}) {
  const hosts: string[] = [];
  const src = new MailSource(
    parseMailConfig({ typ: "poczta", konto: "przyklad.mail", ...extra }),
    secret,
    (host, port) => {
      hosts.push(`${host}:${port}`);
      return Promise.resolve(server.conn());
    },
  );
  return { src, hosts };
}

Deno.test("poczta: pierwszy przebieg ustawia punkt startowy, potem tylko nowe maile", async () => {
  const server = new FakeImap();
  server.add(10, mail({ subject: "Stary" }));
  const { src, hosts } = source(server);
  const first = await src.poll(undefined, 50);
  assertEquals(first.items, []);
  assertEquals(first.cursor, { uidvalidity: "100", uid: 10 });
  assertEquals(hosts, ["imap.example.com:993"]);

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
  assertEquals(second.cursor, { uidvalidity: "100", uid: 11 });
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

Deno.test("poczta: zmiana UIDVALIDITY daje notatkę i nowy punkt startowy", async () => {
  const server = new FakeImap();
  server.add(3, mail({}));
  const { src } = source(server);
  server.uidvalidity = "200";
  const result = await src.poll({ uidvalidity: "100", uid: 50 }, 50);
  assertEquals(result.items, []);
  assertEquals(result.cursor, { uidvalidity: "200", uid: 3 });
  assertEquals(result.notes.length, 1);
  assert(result.notes[0].startsWith("Ciągłość przerwana"));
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
