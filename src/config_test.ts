import { assertEquals, assertThrows } from "@std/assert";
import { parseBot, parseBotFile, parseInterval } from "./config.ts";
import { ConfigError } from "./types.ts";

const deps = { secret: () => Promise.resolve("x") };

export const EXAMPLE = `
[[czujka]]
nazwa = "ogloszenia"
watek = "bot-00000000-0000-0000-0000-000000000000"
co = "5m"
wiadomosc = "Zapisz nowe ogłoszenia."

[czujka.zrodlo]
typ = "poczta"
konto = "przyklad.mail"
folder = "INBOX"

[[czujka.filtr]]
typ = "slowa"
slowa = ["ogłoszenia"]

[[czujka.filtr]]
typ = "jev"
kryteria = "Czy to ogłoszenia parafialne?"
`;

Deno.test("config: przykład się wczytuje", () => {
  const [w] = parseBotFile("przyklad", EXAMPLE, deps);
  assertEquals(w.id, "przyklad/ogloszenia");
  assertEquals(w.intervalMs, 300_000);
  assertEquals(w.filters.map((f) => f.cost), [1, 100]);
  assertEquals(w.secretKeys, [
    "przyklad.mail.user",
    "przyklad.mail.app_password",
    "przyklad.mail.imap_host",
    "przyklad.mail.imap_port",
    "fc.jev.api_key",
  ]);
  assertEquals(
    w.source.description,
    "poczta: konto przyklad.mail, folder INBOX",
  );
});

Deno.test("config: wątek w połączonym środowisku (srodowisko)", () => {
  const [w] = parseBotFile(
    "przyklad",
    EXAMPLE.replace('watek = "bot-', 'srodowisko = "env-1234"\nwatek = "bot-'),
    deps,
  );
  assertEquals(w.environment, "env-1234");
  assertEquals(
    parseBotFile("przyklad", EXAMPLE, deps)[0].environment,
    undefined,
  );
});

Deno.test("config: czytelne błędy", () => {
  const bad = (text: string, message: string) =>
    assertThrows(() => parseBotFile("b", text, deps), ConfigError, message);
  bad("[[czujka]\n", "TOML");
  bad(EXAMPLE.replace('co = "5m"', 'co = "10s"'), "najmniej 30s");
  bad(
    EXAMPLE.replace("nazwa =", "nazwaa = 1\nnazwa ="),
    "nieznane pole nazwaa",
  );
  bad(EXAMPLE.replace('watek = "bot-', 'watek = "--bot-'), "watek");
  bad(EXAMPLE + EXAMPLE, "powtórzona nazwa");
  bad(
    EXAMPLE.replace('typ = "jev"', 'typ = "gpt"'),
    "czujka #1 (ogloszenia): filtr: nieznany typ",
  );
  bad(EXAMPLE.replace('typ = "poczta"', 'typ = "rss"'), "zrodlo: nieznany typ");
  bad(
    EXAMPLE.replace('watek = "bot-', 'srodowisko = "--x"\nwatek = "bot-'),
    "srodowisko",
  );
  assertEquals(parseBotFile("b", "", deps), []);
});

Deno.test("config: interwały", () => {
  assertEquals(parseInterval("30s"), 30_000);
  assertEquals(parseInterval("2h"), 7_200_000);
  assertThrows(() => parseInterval(5), ConfigError);
});

Deno.test("config: stałe godziny i cisza w strefie czujki", () => {
  const text = EXAMPLE.replace(
    'co = "5m"',
    'strefa = "Europe/Warsaw"\no = ["07:00", "pn-pt 16:00"]',
  ) + `
[czujka.cisza]
godziny = "06:00-22:00"
dni = ["pn-pt", "nd"]
szabat = { szerokosc = 50.0, dlugosc = 20.0, margines = 20 }
`;
  const [w] = parseBotFile("przyklad", text, deps);
  assertEquals(w.schedule?.zone, "Europe/Warsaw");
  assertEquals(w.schedule?.slots.map((s) => s.minute), [420, 960]);
  assertEquals(w.quiet?.days, [0, 1, 2, 3, 4, 5]);
  assertEquals(w.quiet?.sabbath?.marginMinutes, 20);
  assertEquals(w.plan.startsWith("o "), true);
  assertEquals(parseBotFile("przyklad", EXAMPLE, deps)[0].plan, "co 300000");
  const bad = (from: string, to: string, message: string) =>
    assertThrows(
      () => parseBotFile("b", EXAMPLE.replace(from, to), deps),
      ConfigError,
      message,
    );
  bad('co = "5m"', 'co = "5m"\no = ["07:00"]\nstrefa = "UTC"', "nie oba");
  bad('co = "5m"', 'o = ["07:00"]', "strefa: wymagana");
  bad('co = "5m"', 'o = ["07:00"]\nstrefa = "Mars/Olympus"', "strefy IANA");
  bad('co = "5m"', 'o = ["7:00"]\nstrefa = "UTC"', "GG:MM");
  bad('co = "5m"', 'o = ["xx 07:00"]\nstrefa = "UTC"', "nieznany dzień");
});

Deno.test("config: błąd w ustawieniach jednej czujki wyłącza tylko ją (R1-1)", () => {
  const second = EXAMPLE.replace('nazwa = "ogloszenia"', 'nazwa = "noc"');
  const endless =
    second.replace('co = "5m"', 'co = "5m"\nstrefa = "Europe/Berlin"') +
    `
[czujka.cisza]
godziny = "10:00-12:00"
dni = "sb"
szabat = { szerokosc = 48.0, dlugosc = 10.0 }
`;
  const { watches, broken } = parseBot("b", EXAMPLE + endless, deps);
  assertEquals(watches.map((w) => w.id), ["b/ogloszenia"]);
  assertEquals(broken.map((b) => b.id), ["b/noc"]);
  assertEquals(broken[0].error.startsWith("czujka #2 (noc): "), true);
  assertEquals(broken[0].error.includes("ani chwili aktywności"), true);
  // Ta sama klasa: inne błędy ustawień czujki też dotyczą tylko jej.
  for (
    const [from, to] of [
      ['co = "5m"', 'co = "10s"'],
      ['watek = "bot-', 'watek = "--bot-'],
      ['typ = "jev"', 'typ = "gpt"'],
      ['typ = "poczta"', 'typ = "rss"'],
      ["wiadomosc =", "nieznane = 1\nwiadomosc ="],
      ['co = "5m"', 'o = ["7:00"]\nstrefa = "UTC"'],
    ]
  ) {
    const r = parseBot("b", EXAMPLE + second.replace(from, to), deps);
    assertEquals(r.watches.map((w) => w.id), ["b/ogloszenia"], to);
    assertEquals(r.broken.map((b) => b.id), ["b/noc"], to);
  }
  // Błędy, których nie da się przypisać jednej czujce, dotyczą całego pliku.
  const whole = (text: string, message: string) =>
    assertThrows(() => parseBot("b", text, deps), ConfigError, message);
  whole(EXAMPLE + EXAMPLE, "powtórzona nazwa");
  whole(EXAMPLE + second.replace('"noc"', '"Zła nazwa"'), "nazwa:");
  whole(EXAMPLE + "[[czujka]]\n", "nazwa:");
  whole("[[czujka]\n", "TOML");
  whole("inne = 1\n" + EXAMPLE, "nieznane pole");
});

Deno.test("config (L1-8): filtr jev przy źródle limity jest odrzucony", () => {
  const limits = `
[[czujka]]
nazwa = "limity"
watek = "bot-00000000-0000-0000-0000-000000000000"
co = "5m"
wiadomosc = "Sprawdź."
[czujka.zrodlo]
typ = "limity"
[[czujka.zrodlo.kolektor]]
nazwa = "host-a"
typ = "cache"
katalog = "/atrapa/cache"
[[czujka.zrodlo.okno]]
nazwa = "tydzien"
pomiary = ["host-a:dostawca/weekly"]
[[czujka.zrodlo.pula]]
nazwa = "alfa"
modele = "M"
hosty = ["host-a"]
budzet = "tydzien"
`;
  // Bez filtra albo z filtrem słów – poprawne.
  assertEquals(parseBotFile("p", limits, deps)[0].id, "p/limity");
  assertEquals(
    parseBotFile(
      "p",
      `${limits}\n[[czujka.filtr]]\ntyp = "slowa"\nslowa = ["tydzien"]\n`,
      deps,
    )[0].filters.length,
    1,
  );
  assertThrows(
    () =>
      parseBotFile(
        "p",
        `${limits}\n[[czujka.filtr]]\ntyp = "jev"\nkryteria = "Czy warto?"\n`,
        deps,
      ),
    ConfigError,
    "filtr jev wywołuje model",
  );
});
