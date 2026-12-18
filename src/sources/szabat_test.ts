import { assert, assertEquals } from "@std/assert";
import { parseBot, parseBotFile } from "../config.ts";
import { localParts, sunsetUtc } from "../czas.ts";
import { sabbathWatch } from "../testing/fakes.ts";
import { SabbathSource } from "./szabat.ts";

const deps = { secret: () => Promise.reject(new Error("bez sekretów")) };
const MIN = 60_000;
const place = { latitude: 50, longitude: 20 };

Deno.test("szabat: wymagane pola, wyłącznie własny plan, błędy dotyczą tylko tej czujki", () => {
  const ok = sabbathWatch();
  for (
    const bad of [
      ok.replace('strefa = "Europe/Warsaw"', ""),
      ok.replace("Europe/Warsaw", "Nie/Ma"),
      ok.replace('moment = "poczatek"', ""),
      ok.replace('moment = "poczatek"', 'moment = "piatek"'),
      ok.replace("szerokosc = 50.0", ""),
      ok.replace("50.0", "nan"),
      ok.replace("50.0", "80.0"),
      ok.replace("20.0", "181.0"),
      ok.replace("przesuniecie", "przesuniecia"),
      ok.replace("przesuniecie = 0", "przesuniecie = -0.5"),
      sabbathWatch("poczatek", -721),
      sabbathWatch("poczatek", 721),
      ok.replace("strefa", 'co = "2m"\nstrefa'),
      ok.replace("strefa", 'o = ["08:00"]\nstrefa'),
      ok + '[[czujka.filtr]]\ntyp = "slowa"\nslowa = ["test"]',
    ]
  ) {
    const { watches, broken } = parseBot(
      "bot",
      bad + sabbathWatch("koniec"),
      deps,
    );
    assertEquals(broken.map((b) => b.id), ["bot/poczatek"], bad);
    assertEquals(watches.map((w) => w.id), ["bot/koniec"], bad);
  }
});

Deno.test("szabat: domyślnie o zachodzie, lokalna zmiana czasu wiosną i jesienią", async () => {
  const [watch] = parseBotFile(
    "bot",
    sabbathWatch().replace("przesuniecie = 0", ""),
    deps,
  );
  assertEquals(watch.secretKeys, []);
  assertEquals(await watch.source.endpoints(), []);
  const calendar = watch.source.calendar!;
  for (const [month, day] of [[3, 27], [10, 23]]) {
    const first = calendar.next(Date.UTC(2026, month - 1, day));
    const second = calendar.next(first.at + 1);
    assertEquals(first.at, sunsetUtc(2026, month, day, place));
    assertEquals(second.at, sunsetUtc(2026, month, day + 7, place));
    const hours = (t: number) =>
      localParts(t, calendar.zone).hour - new Date(t).getUTCHours();
    assertEquals(hours(second.at) - hours(first.at), month === 3 ? 1 : -1);
  }
});

Deno.test("szabat: lokalny piątek to już sobota UTC, przesunięcie może zmienić dzień", () => {
  const source = new SabbathSource({
    moment: "poczatek",
    szerokosc: 35,
    dlugosc: -120,
  }, "America/Los_Angeles");
  const sunset = source.calendar.next(Date.parse("2026-06-12T10:00Z")).at;
  assertEquals(new Date(sunset).getUTCDay(), 6);
  assertEquals(localParts(sunset, "America/Los_Angeles").weekday, 5);
  for (const [minutes, longitude, weekday] of [[-720, 120, 4], [720, 0, 6]]) {
    const { calendar } = new SabbathSource({
      moment: "poczatek",
      szerokosc: 0,
      dlugosc: longitude,
      przesuniecie: minutes,
    }, "UTC");
    const expected = sunsetUtc(2026, 6, 12, { latitude: 0, longitude }) +
      minutes * MIN;
    assertEquals(new Date(expected).getUTCDay(), weekday);
    assertEquals(calendar.next(expected - 1).at, expected);
    assertEquals(calendar.next(expected).at, expected);
    assert(calendar.next(expected + 1).at > expected);
  }
});
