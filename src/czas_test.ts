import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  formatLocal,
  nextSlot,
  parseDays,
  parseQuiet,
  parseSchedule,
  quietState,
  sunsetUtc,
} from "./czas.ts";
import { ConfigError } from "./types.ts";

const at = (iso: string) => Date.parse(iso);

Deno.test("czas: dni tygodnia – listy, zakresy, zakres przez niedzielę, diakrytyki", () => {
  assertEquals(parseDays("pn-pt", "o"), [1, 2, 3, 4, 5]);
  assertEquals(parseDays("pt-pn", "o"), [0, 1, 5, 6]);
  assertEquals(parseDays("śr, nd", "o"), [0, 3]);
  assertThrows(() => parseDays("pon", "o"), ConfigError);
  assertThrows(() => parseDays("pn-wt-sr", "o"), ConfigError);
});

Deno.test("czas: harmonogram – złe wpisy odrzucone", () => {
  for (const bad of [[], ["7:00"], ["24:00"], ["07:60"], ["pn 07:00 x"], [7]]) {
    assertThrows(() => parseSchedule(bad, "UTC"), ConfigError);
  }
});

Deno.test("czas: następny termin z dniami tygodnia", () => {
  const s = parseSchedule(["07:00", "pn-pt 16:00"], "Europe/Warsaw");
  // Piątek 10:00 czasu lokalnego (CET = UTC+1).
  assertEquals(
    nextSlot(s, at("2026-12-11T09:00:00Z")),
    at("2026-12-11T15:00:00Z"),
  );
  // Piątek po 16:00 → sobota 07:00 (16:00 tylko w dni robocze).
  assertEquals(
    nextSlot(s, at("2026-12-11T15:00:00Z")),
    at("2026-12-12T06:00:00Z"),
  );
  assertEquals(
    nextSlot(s, at("2026-12-12T06:00:00Z")),
    at("2026-12-13T06:00:00Z"),
  );
});

Deno.test("czas: zmiana czasu – godzina nieistniejąca raz, powtórzona tylko raz", () => {
  const s = parseSchedule(["02:30"], "Europe/Warsaw");
  // 29.03.2026: 02:00 CET → 03:00 CEST; 02:30 nie istnieje → 03:30 CEST.
  const spring = nextSlot(s, at("2026-03-28T12:00:00Z"));
  assertEquals(spring, at("2026-03-29T01:30:00Z"));
  assertEquals(nextSlot(s, spring), at("2026-03-30T00:30:00Z"));
  // 25.10.2026: 03:00 CEST → 02:00 CET; 02:30 występuje dwa razy.
  const autumn = nextSlot(s, at("2026-10-24T12:00:00Z"));
  assertEquals(autumn, at("2026-10-25T00:30:00Z"));
  // Po pierwszym wystąpieniu (i w trakcie drugiego) następny termin to jutro.
  assertEquals(nextSlot(s, autumn), at("2026-10-26T01:30:00Z"));
  assertEquals(
    nextSlot(s, at("2026-10-25T01:30:00Z")),
    at("2026-10-26T01:30:00Z"),
  );
});

Deno.test("czas: cisza poza godzinami i dniami aktywności", () => {
  const q = parseQuiet({ godziny: "06:00-22:00", dni: "pn-pt" }, "UTC");
  assertEquals(quietState(q, at("2026-12-10T12:00:00Z")), null);
  assertEquals(quietState(q, at("2026-12-10T22:00:00Z")), {
    until: at("2026-12-11T06:00:00Z"),
    reason: "poza godzinami",
  });
  // Piątek wieczorem → poniedziałek 06:00.
  assertEquals(
    quietState(q, at("2026-12-11T23:00:00Z"))?.until,
    at("2026-12-14T06:00:00Z"),
  );
  assertEquals(
    quietState(q, at("2026-12-13T05:59:00Z"))?.until,
    at("2026-12-14T06:00:00Z"),
  );
  // Koniec doby jako 24:00.
  const late = parseQuiet({ godziny: "08:00-24:00" }, "UTC");
  assertEquals(quietState(late, at("2026-12-10T23:59:00Z")), null);
});

Deno.test("czas: szabat od zachodu w piątek do zachodu w sobotę, z marginesem", () => {
  // Wymyślone współrzędne (środek Europy), strefa Europe/Berlin.
  const place = { latitude: 48, longitude: 10 };
  const q = parseQuiet({
    godziny: "06:00-22:00",
    szabat: { szerokosc: 48, dlugosc: 10, margines: 15 },
  }, "Europe/Berlin");
  const friday = sunsetUtc(2026, 12, 11, place);
  const saturday = sunsetUtc(2026, 12, 12, place);
  // Zachód w grudniu ok. 16:25 czasu lokalnego (15:25 UTC).
  assert(
    friday > at("2026-12-11T15:00:00Z") && friday < at("2026-12-11T15:50:00Z"),
  );
  assertEquals(quietState(q, friday - 16 * 60_000), null);
  assertEquals(quietState(q, friday - 14 * 60_000), {
    until: saturday + 15 * 60_000,
    reason: "szabat",
  });
  assertEquals(quietState(q, saturday + 16 * 60_000), null);
  // Sobota rano: szabat trwa (a noc wcześniej i tak była cicha).
  assertEquals(
    quietState(q, at("2026-12-12T08:00:00Z"))?.until,
    saturday + 15 * 60_000,
  );
});

Deno.test("czas: cisza – złe ustawienia odrzucone", () => {
  for (
    const bad of [
      {},
      { godziny: "22:00-06:00" },
      { godziny: "6-22" },
      { dni: [] },
      { szabat: { szerokosc: 70, dlugosc: 10 } },
      { szabat: { szerokosc: 48, dlugosc: 10, margines: 500 } },
      { godziny: "06:00-22:00", nieznane: 1 },
    ]
  ) {
    assertThrows(() => parseQuiet(bad, "UTC"), ConfigError, undefined);
  }
});

Deno.test("czas: zapis lokalny do statusu", () => {
  assertEquals(
    formatLocal(at("2026-07-01T05:00:00Z"), "Europe/Warsaw"),
    "2026-07-01 07:00 (Europe/Warsaw)",
  );
});
