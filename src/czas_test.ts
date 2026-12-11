import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  formatLocal,
  localParts,
  nextSlot,
  parseDays,
  parseQuiet,
  parseSchedule,
  type Quiet,
  QUIET_RECHECK_MS,
  quietProblem,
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
  assertThrows(() => parseDays("constructor", "o"), ConfigError);
  assertThrows(() => parseDays("pn-hasOwnProperty", "o"), ConfigError);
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

Deno.test("czas: margines po sobotnim zachodzie sięgający niedzieli (R1-5)", () => {
  const place = { latitude: 43, longitude: -9 };
  const q = parseQuiet({
    szabat: { szerokosc: 43, dlugosc: -9, margines: 120 },
  }, "Europe/Madrid");
  const saturday = sunsetUtc(2026, 6, 13, place);
  const sunday = saturday + 115 * 60_000;
  assertEquals(localParts(sunday, "Europe/Madrid").weekday, 0);
  assertEquals(quietState(q, sunday), {
    until: saturday + 120 * 60_000,
    reason: "szabat",
  });
  assertEquals(quietState(q, saturday + 121 * 60_000), null);
});

Deno.test("czas: druga 02:00 po cofnięciu zegara nie zatrzymuje obliczeń (R1-1)", () => {
  const q = parseQuiet({ godziny: "02:45-24:00" }, "Europe/Warsaw");
  // 01:00 UTC = druga 02:00 czasu lokalnego (CET) w dniu zmiany czasu.
  assertEquals(quietState(q, at("2026-10-25T01:00:00Z")), {
    until: at("2026-10-25T01:45:00Z"),
    reason: "poza godzinami",
  });
});

Deno.test("czas: cisza bez końca i miejsce bez zachodu – błąd konfiguracji, a obliczenia nie rzucają (R1-1)", () => {
  const endless = {
    godziny: "10:00-12:00",
    dni: "sb",
    szabat: { szerokosc: 48, dlugosc: 10 },
  };
  assertThrows(
    () => parseQuiet(endless, "Europe/Berlin"),
    ConfigError,
    "ani chwili aktywności",
  );
  assertThrows(
    () => parseQuiet({ szabat: { szerokosc: 66, dlugosc: 10 } }, "UTC"),
    ConfigError,
    "nie zachodzi",
  );
  // Te same ustawienia z pominięciem sprawdzenia: wynik zamiast wyjątku.
  const now = at("2026-12-12T10:30:00Z");
  const q: Quiet = {
    zone: "Europe/Berlin",
    activeFrom: 600,
    activeTo: 720,
    days: [6],
    sabbath: { latitude: 48, longitude: 10, marginMinutes: 10 },
  };
  assertEquals(quietState(q, now), {
    until: now + QUIET_RECHECK_MS,
    reason: "szabat",
    unknown: true,
  });
  const polar: Quiet = {
    zone: "UTC",
    activeFrom: 0,
    activeTo: 1440,
    days: [0, 1, 2, 3, 4, 5, 6],
    sabbath: { latitude: 80, longitude: 10, marginMinutes: 10 },
  };
  for (const day of ["2026-06-12", "2026-06-13", "2026-12-12", "2026-06-15"]) {
    quietState(polar, at(`${day}T12:00:00Z`));
  }
});

Deno.test("czas: zmiana czasu – okno w wiosennej luce pomija tylko ten tydzień, nie jest błędem (R2-1)", () => {
  // Warszawa: 2026-03-29 02:00 → 03:00; Nikozja: 03:00 → 04:00 (obie 01:00 UTC).
  for (
    const [zone, hours] of [
      ["Europe/Warsaw", "02:15-02:45"],
      ["Asia/Nicosia", "03:15-03:45"],
    ]
  ) {
    const q = parseQuiet({ godziny: hours, dni: "nd" }, zone);
    for (const year of [2026, 2027, 2028]) {
      assertEquals(quietProblem(q, year), null, `${zone} ${year}`);
    }
    // Sobota przed zmianą: niedzielne okno wypada w luce, więc najbliższe
    // otwarcie to następna niedziela (czas letni: 00:15 UTC).
    assertEquals(quietState(q, at("2026-03-28T12:00:00Z")), {
      until: at("2026-04-05T00:15:00Z"),
      reason: "poza godzinami",
    }, zone);
    // Codzienne okno: po luce następny dzień, bez „nieznanego końca”.
    const daily = parseQuiet({ godziny: hours }, zone);
    assertEquals(quietState(daily, at("2026-03-29T00:00:00Z")), {
      until: at("2026-03-30T00:15:00Z"),
      reason: "poza godzinami",
    }, zone);
  }
});

Deno.test("czas: zmiana czasu – po cofnięciu zegara okno otwiera się drugi raz tej samej nocy (R2-1)", () => {
  // 2026-10-25 01:00 UTC: Warszawa 03:00 → 02:00, Nikozja 04:00 → 03:00.
  for (
    const [zone, hours, wider] of [
      ["Europe/Warsaw", "02:15-02:30", "01:00-02:30"],
      ["Asia/Nicosia", "03:15-03:30", "02:00-03:30"],
    ]
  ) {
    // Po pierwszym wystąpieniu godziny 02:50 (03:50): drugie 02:15 (03:15).
    const q = parseQuiet({ godziny: hours }, zone);
    assertEquals(quietState(q, at("2026-10-25T00:50:00Z")), {
      until: at("2026-10-25T01:15:00Z"),
      reason: "poza godzinami",
    }, zone);
    // Okno zaczęte przed zmianą: znów otwarte od chwili cofnięcia zegara.
    const w = parseQuiet({ godziny: wider }, zone);
    assertEquals(quietState(w, at("2026-10-25T00:40:00Z")), {
      until: at("2026-10-25T01:00:00Z"),
      reason: "poza godzinami",
    }, zone);
    assertEquals(quietState(w, at("2026-10-25T01:10:00Z")), null, zone);
    // Tylko w niedziele: drugie wystąpienie też się liczy.
    const sunday = parseQuiet({ godziny: hours, dni: "nd" }, zone);
    assertEquals(
      quietState(sunday, at("2026-10-25T00:50:00Z"))?.until,
      at("2026-10-25T01:15:00Z"),
      zone,
    );
  }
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

Deno.test("czas: zmiana czasu w strefach o dużym i ujemnym przesunięciu – oba wystąpienia godziny, luka pomija tydzień (R3-1)", () => {
  const cases: {
    zone: string;
    back: { hours: string; from: string; first: string; second: string };
    gap: { hours: string; from: string; next: string };
  }[] = [
    {
      // 2026-04-04 14:00 UTC: 03:00 NZDT (UTC+13) → 02:00 NZST (UTC+12);
      // 2026-09-26 14:00 UTC: 02:00 NZST → 03:00 NZDT.
      zone: "Pacific/Auckland",
      back: {
        hours: "02:15-02:30",
        from: "2026-04-04T13:05:00Z",
        first: "2026-04-04T13:15:00Z",
        second: "2026-04-04T14:15:00Z",
      },
      gap: {
        hours: "02:15-02:45",
        from: "2026-09-26T12:00:00Z",
        next: "2026-10-03T13:15:00Z",
      },
    },
    {
      // 2026-11-01 06:00 UTC: 02:00 EDT (UTC−4) → 01:00 EST (UTC−5);
      // 2026-03-08 07:00 UTC: 02:00 EST → 03:00 EDT.
      zone: "America/New_York",
      back: {
        hours: "01:15-01:30",
        from: "2026-11-01T05:05:00Z",
        first: "2026-11-01T05:15:00Z",
        second: "2026-11-01T06:15:00Z",
      },
      gap: {
        hours: "02:15-02:45",
        from: "2026-03-08T05:00:00Z",
        next: "2026-03-15T06:15:00Z",
      },
    },
  ];
  for (const { zone, back, gap } of cases) {
    const q = parseQuiet({ godziny: back.hours, dni: "nd" }, zone);
    assertEquals(quietState(q, at(back.from))?.until, at(back.first), zone);
    // Po pierwszym oknie: drugie wystąpienie tej samej godziny.
    const after = at(back.first) + 20 * 60_000;
    assertEquals(quietState(q, after)?.until, at(back.second), zone);
    // Termin `o` o tej godzinie: pierwsze wystąpienie, raz.
    const s = parseSchedule([`nd ${back.hours.slice(0, 5)}`], zone);
    assertEquals(nextSlot(s, at(back.from)), at(back.first), zone);
    // Wiosenna luka: tylko ten tydzień pominięty, bez błędu.
    const g = parseQuiet({ godziny: gap.hours, dni: "nd" }, zone);
    assertEquals(quietProblem(g, 2026), null, zone);
    assertEquals(quietState(g, at(gap.from)), {
      until: at(gap.next),
      reason: "poza godzinami",
    }, zone);
  }
});
