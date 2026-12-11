import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  activeMs,
  describePauses,
  localSunset,
  nextPause,
  parsePauses,
  pausedAt,
  pauseIntervals,
  pauseProblem,
  type PauseWindow,
} from "./okna_ciszy.ts";
import { ConfigError } from "./types.ts";

const at = (iso: string) => Date.parse(iso);
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Fikcyjny punkt na południku zerowym (strefa Europe/London). */
const MERIDIAN = { latitude: 51.5, longitude: 0 };
/** Fikcyjne miejsce do testów stref ze zmianą czasu. */
const PLACE = { latitude: 50, longitude: 10 };

function fixed(
  zone: string,
  from: [number, string],
  to: [number, string],
): PauseWindow {
  const min = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  return {
    zone,
    from: { day: from[0], minute: min(from[1]) },
    to: { day: to[0], minute: min(to[1]) },
  };
}

Deno.test("okna ciszy: zachód zgodny z niezależnym obliczeniem (±1 min)", () => {
  // Wartości referencyjne (UTC) policzone osobno, inną metodą niż kod:
  // pozycja Słońca według Meeusa („Astronomical Algorithms”, rozdz. 25, niska
  // precyzja) i szukanie bisekcją chwili, gdy wysokość Słońca spada poniżej
  // −0,833°. To nie są dane z tablic astronomicznych.
  const cases: [number, number, number, string][] = [
    [2026, 3, 20, "2026-03-20T18:13:02Z"],
    [2026, 6, 21, "2026-06-21T20:21:02Z"],
    [2026, 9, 23, "2026-09-23T17:56:11Z"],
    [2026, 12, 21, "2026-12-21T15:52:56Z"],
  ];
  for (const [year, month, day, expected] of cases) {
    const t = localSunset(
      { year, month, day, weekday: 0 },
      MERIDIAN,
      "Europe/London",
    );
    const diff = Math.abs(t - at(expected)) / MIN;
    assert(diff <= 1, `${expected}: różnica ${diff.toFixed(1)} min`);
  }
});

Deno.test("okna ciszy: zachód dla daty lokalnej daleko od południka zerowego", () => {
  // Strefa UTC+12 i długość 175°E: zachód lokalnie ok. 21:00, czyli rano
  // UTC tej samej daty; ma wyjść data lokalna, nie data UTC.
  const t = localSunset(
    { year: 2026, month: 1, day: 10, weekday: 6 },
    { latitude: -41, longitude: 175 },
    "Pacific/Auckland",
  );
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Pacific/Auckland",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(t));
  assertEquals(local, "2026-01-10");
});

Deno.test("okna ciszy: granice okna o stałych godzinach – minuta przed i po", () => {
  // pt 18:00 → sb 20:00 w UTC; 2026-12-11 to piątek.
  const w = [fixed("UTC", [5, "18:00"], [6, "20:00"])];
  assertEquals(pausedAt(w, at("2026-12-11T17:59:00Z")), null);
  assertEquals(pausedAt(w, at("2026-12-11T18:00:00Z")), {
    start: at("2026-12-11T18:00:00Z"),
    end: at("2026-12-12T20:00:00Z"),
  });
  assert(pausedAt(w, at("2026-12-12T19:59:00Z")));
  assertEquals(pausedAt(w, at("2026-12-12T20:00:00Z")), null);
  assertEquals(nextPause(w, at("2026-12-12T20:00:00Z")), {
    start: at("2026-12-18T18:00:00Z"),
    end: at("2026-12-19T20:00:00Z"),
  });
});

Deno.test("okna ciszy: zachód z przesunięciem – minuta przed i po", () => {
  const w: PauseWindow[] = [{
    zone: "Europe/London",
    place: MERIDIAN,
    from: { day: 5, sunset: -20 },
    to: { day: 6, sunset: 60 },
  }];
  const fri = localSunset(
    { year: 2026, month: 12, day: 11, weekday: 5 },
    MERIDIAN,
    "Europe/London",
  );
  const sat = localSunset(
    { year: 2026, month: 12, day: 12, weekday: 6 },
    MERIDIAN,
    "Europe/London",
  );
  const start = fri - 20 * MIN;
  const end = sat + 60 * MIN;
  assertEquals(pausedAt(w, start - MIN), null);
  assertEquals(pausedAt(w, start), { start, end });
  assertEquals(pausedAt(w, end - MIN), { start, end });
  assertEquals(pausedAt(w, end), null);
  assertEquals(
    describePauses(w),
    "pt zachód−20 min → sb zachód+60 min (Europe/London)",
  );
});

Deno.test("okna ciszy: okno przez północ i przez granicę tygodnia", () => {
  // sb 22:00 → pn 06:00: przez dwie północe i przez niedzielę.
  const w = [fixed("UTC", [6, "22:00"], [1, "06:00"])];
  assertEquals(pausedAt(w, at("2026-12-13T12:00:00Z")), {
    start: at("2026-12-12T22:00:00Z"),
    end: at("2026-12-14T06:00:00Z"),
  });
  assertEquals(pausedAt(w, at("2026-12-14T06:00:00Z")), null);
  // Ten sam dzień, koniec przed początkiem: prawie cały tydzień.
  const long = [fixed("UTC", [3, "12:00"], [3, "08:00"])];
  assertEquals(
    pausedAt(long, at("2026-12-16T12:00:00Z"))?.end,
    at("2026-12-23T08:00:00Z"),
  );
  assertEquals(pausedAt(long, at("2026-12-16T10:00:00Z")), null);
});

Deno.test("okna ciszy: zmiana czasu – godzina lokalna zachowana po obu stronach", () => {
  // Europe/Berlin: 2026-03-29 przestawienie naprzód, 2026-10-25 wstecz.
  const w = [fixed("Europe/Berlin", [6, "22:00"], [0, "10:00"])];
  // Sobota 28.03 22:00 CET (21:00Z) → niedziela 29.03 10:00 CEST (08:00Z).
  assertEquals(pausedAt(w, at("2026-03-28T21:00:00Z")), {
    start: at("2026-03-28T21:00:00Z"),
    end: at("2026-03-29T08:00:00Z"),
  });
  assertEquals(
    activeMs(w, at("2026-03-28T20:00:00Z"), at("2026-03-29T09:00:00Z")),
    2 * HOUR,
  );
  // Sobota 24.10 22:00 CEST (20:00Z) → niedziela 25.10 10:00 CET (09:00Z): 13 h.
  const autumn = pausedAt(w, at("2026-10-25T00:00:00Z"))!;
  assertEquals(autumn, {
    start: at("2026-10-24T20:00:00Z"),
    end: at("2026-10-25T09:00:00Z"),
  });
  assertEquals(pausedAt(w, at("2026-10-25T08:59:00Z"))?.end, autumn.end);
  assertEquals(pausedAt(w, at("2026-10-25T09:00:00Z")), null);
});

Deno.test("okna ciszy (C1-7): godzina powtórzona jesienią – koniec przy drugim wystąpieniu", () => {
  // Europe/Berlin, 2026-10-25: 03:00 CEST → 02:00 CET, 02:30 jest dwa razy
  // (00:30Z i 01:30Z). Okno sb 22:00 → nd 02:30 kończy się przy drugim.
  const w = [fixed("Europe/Berlin", [6, "22:00"], [0, "02:30"])];
  const autumn = {
    start: at("2026-10-24T20:00:00Z"),
    end: at("2026-10-25T01:30:00Z"),
  };
  assertEquals(pausedAt(w, at("2026-10-25T00:45:00Z")), autumn);
  assertEquals(pausedAt(w, at("2026-10-25T01:29:00Z")), autumn);
  assertEquals(pausedAt(w, at("2026-10-25T01:30:00Z")), null);
  // Godzina powtórzona na początku okna: pierwsze wystąpienie.
  const early = [fixed("Europe/Berlin", [0, "02:30"], [0, "05:00"])];
  assertEquals(pausedAt(early, at("2026-10-25T00:30:00Z")), {
    start: at("2026-10-25T00:30:00Z"),
    end: at("2026-10-25T04:00:00Z"),
  });
  assertEquals(pausedAt(early, at("2026-10-25T00:29:00Z")), null);
  assertEquals(pauseProblem(w, 2026), null);
  assertEquals(pauseProblem(early, 2026), null);
});

Deno.test("okna ciszy (C1-7): luka wiosną – okno z luki znika na tę noc, nie rośnie do tygodnia", () => {
  // Europe/Berlin, 2026-03-29: 02:00 CET → 03:00 CEST (01:00Z); 02:30 nie ma.
  const w = [fixed("Europe/Berlin", [0, "02:30"], [0, "03:00"])];
  assertEquals(pauseProblem(w, 2026), null);
  parsePauses(
    [{
      strefa: "Europe/Berlin",
      od: { dzien: "nd", godzina: "02:30" },
      do: { dzien: "nd", godzina: "03:00" },
    }],
    "okno_ciszy",
    2026,
  );
  for (
    const iso of [
      "2026-03-29T00:59:00Z",
      "2026-03-29T01:00:00Z",
      "2026-03-30T12:00:00Z",
    ]
  ) {
    assertEquals(pausedAt(w, at(iso)), null, iso);
  }
  assertEquals(nextPause(w, at("2026-03-28T12:00:00Z")), {
    start: at("2026-04-05T00:30:00Z"),
    end: at("2026-04-05T01:00:00Z"),
  });
  assertEquals(
    activeMs(w, at("2026-03-23T00:00:00Z"), at("2026-03-30T00:00:00Z")),
    7 * 24 * HOUR,
  );
  // Tydzień wcześniej zwykłe pół godziny.
  assertEquals(pausedAt(w, at("2026-03-22T01:45:00Z")), {
    start: at("2026-03-22T01:30:00Z"),
    end: at("2026-03-22T02:00:00Z"),
  });
  // Koniec w luce: okno kończy się w chwili przestawienia.
  const late = [fixed("Europe/Berlin", [6, "23:00"], [0, "02:30"])];
  assertEquals(pausedAt(late, at("2026-03-29T00:59:00Z")), {
    start: at("2026-03-28T22:00:00Z"),
    end: at("2026-03-29T01:00:00Z"),
  });
  assertEquals(pausedAt(late, at("2026-03-29T01:00:00Z")), null);
  assertEquals(pauseProblem(late, 2026), null);
});

Deno.test("okna ciszy: zachód przy zmianie czasu w strefie z DST", () => {
  const w: PauseWindow[] = [{
    zone: "Europe/Berlin",
    place: PLACE,
    from: { day: 5, sunset: 0 },
    to: { day: 6, sunset: 0 },
  }];
  for (const iso of ["2026-03-27T12:00:00Z", "2026-10-23T12:00:00Z"]) {
    const next = nextPause(w, at(iso))!;
    const length = (next.end - next.start) / HOUR;
    // Doba między zachodami różni się od 24 h o zmianę długości dnia i czasu.
    assert(length > 22 && length < 26, `${iso}: ${length} h`);
  }
});

Deno.test("okna ciszy: czas aktywny, scalanie i okna zachodzące", () => {
  const w = [
    fixed("UTC", [5, "18:00"], [6, "12:00"]),
    fixed("UTC", [6, "10:00"], [6, "20:00"]),
  ];
  const ints = pauseIntervals(
    w,
    at("2026-12-10T00:00:00Z"),
    at("2026-12-14T00:00:00Z"),
  );
  assertEquals(ints, [{
    start: at("2026-12-11T18:00:00Z"),
    end: at("2026-12-12T20:00:00Z"),
  }]);
  assertEquals(
    activeMs(w, at("2026-12-11T00:00:00Z"), at("2026-12-13T00:00:00Z")),
    48 * HOUR - 26 * HOUR,
  );
  assertEquals(activeMs(undefined, 0, 5 * HOUR), 5 * HOUR);
  assertEquals(activeMs([], 0, 5 * HOUR), 5 * HOUR);
  assertEquals(pausedAt(undefined, 0), null);
  assertEquals(nextPause([], 0), null);
});

Deno.test("okna ciszy: konfiguracja – składnia i walidacja", () => {
  const ok = parsePauses([{
    strefa: "Europe/Berlin",
    szerokosc: 50,
    dlugosc: 10,
    od: { dzien: "pt", zachod: -20 },
    do: { dzien: "Sb", godzina: "21:00" },
  }]);
  assertEquals(ok[0].from, { day: 5, sunset: -20 });
  assertEquals(ok[0].to, { day: 6, minute: 21 * 60 });
  assertEquals(parsePauses([]), []);
  const base = {
    strefa: "UTC",
    od: { dzien: "pt", godzina: "18:00" },
    do: { dzien: "sb", godzina: "20:00" },
  };
  const bad: unknown[] = [
    {},
    [{ ...base, strefa: undefined }],
    [{ ...base, strefa: "Mars/Olympus" }],
    [{ ...base, od: { dzien: "piątek", godzina: "18:00" } }],
    // Klucze odziedziczone po Object to nie dni (wcześniej RangeError).
    [{ ...base, od: { dzien: "constructor", godzina: "18:00" } }],
    [{ ...base, do: { dzien: "toString", godzina: "20:00" } }],
    [{ ...base, od: { dzien: "__proto__", godzina: "18:00" } }],
    [{ ...base, od: { dzien: "pt", godzina: "25:00" } }],
    [{ ...base, od: { dzien: "pt", godzina: "18:60" } }],
    [{ ...base, od: { dzien: "pt" } }],
    [{ ...base, od: { dzien: "pt", godzina: "18:00", zachod: 0 } }],
    [{ ...base, od: { dzien: "pt", zachod: 0 } }],
    [{ ...base, od: { dzien: "pt", zachod: 1.5 }, szerokosc: 50, dlugosc: 10 }],
    [{ ...base, szerokosc: 50 }],
    [{ ...base, do: base.od }],
    [{ ...base, kolor: "x" }],
    [{ ...base, od: { dzien: "pt", godzina: "18:00", typ: "x" } }],
    // Okna razem zakrywają cały tydzień.
    [
      {
        ...base,
        od: { dzien: "pn", godzina: "00:00" },
        do: { dzien: "cz", godzina: "00:00" },
      },
      {
        ...base,
        od: { dzien: "cz", godzina: "00:00" },
        do: { dzien: "pn", godzina: "00:00" },
      },
    ],
    // Ten sam dzień, zachód raz przed, raz po stałej godzinie.
    [{
      ...base,
      szerokosc: 50,
      dlugosc: 10,
      strefa: "Europe/Berlin",
      od: { dzien: "pt", zachod: 0 },
      do: { dzien: "pt", godzina: "18:00" },
    }],
  ];
  for (const value of bad) assertThrows(() => parsePauses(value), ConfigError);
});

Deno.test("okna ciszy: brak zachodu – czytelny błąd konfiguracji, a obliczenia dają ciszę", () => {
  const polar = {
    strefa: "UTC",
    szerokosc: 80,
    dlugosc: 20,
    od: { dzien: "pt", zachod: 0 },
    do: { dzien: "sb", zachod: 0 },
  };
  const err = assertThrows(
    () => parsePauses([polar], "okno_ciszy", 2026),
    ConfigError,
  );
  assert(err.message.includes("nie zawsze zachodzi"), err.message);
  const w: PauseWindow[] = [{
    zone: "UTC",
    place: { latitude: 80, longitude: 20 },
    from: { day: 5, sunset: 0 },
    to: { day: 6, sunset: 0 },
  }];
  // Dzień polarny: od północy piątku do końca soboty – cisza, nie wybudzenie.
  assertEquals(pausedAt(w, at("2026-06-19T00:00:00Z")), {
    start: at("2026-06-19T00:00:00Z"),
    end: at("2026-06-21T00:00:00Z"),
  });
  assert(pauseProblem(w, 2026));
});

Deno.test("okna ciszy (C1-8): brak zachodu – przesunięcia liczone od skrajnych chwil doby", () => {
  // pt zachód−12 h → sb zachód+12 h w dniu polarnym: zachód „gdzieś” w
  // piątek, więc najwcześniejszy początek to czwartek 12:00, a najpóźniejszy
  // koniec – niedziela 12:00.
  const w: PauseWindow[] = [{
    zone: "UTC",
    place: { latitude: 80, longitude: 20 },
    from: { day: 5, sunset: -720 },
    to: { day: 6, sunset: 720 },
  }];
  const expected = {
    start: at("2026-06-18T12:00:00Z"),
    end: at("2026-06-21T12:00:00Z"),
  };
  assertEquals(pausedAt(w, at("2026-06-18T18:00:00Z")), expected);
  assertEquals(pausedAt(w, at("2026-06-21T06:00:00Z")), expected);
  assertEquals(pausedAt(w, at("2026-06-18T11:59:00Z")), null);
  assertEquals(pausedAt(w, at("2026-06-21T12:00:00Z")), null);
});

Deno.test("okna ciszy (C1-8, runda 2): brak zachodu – kolejność przesunięć względem tego samego zachodu wskazuje koniec w następnym tygodniu", () => {
  // pt zachód+120 → pt zachód−120: koniec przed początkiem, więc w następny
  // piątek. Bez zachodu (dzień polarny) też: sobota jest ciszą.
  const w: PauseWindow[] = [{
    zone: "UTC",
    place: { latitude: 80, longitude: 20 },
    from: { day: 5, sunset: 120 },
    to: { day: 5, sunset: -120 },
  }];
  assert(pausedAt(w, at("2026-06-20T12:00:00Z")), "sobota w ciszy");
  assert(pausedAt(w, at("2026-06-19T12:00:00Z")), "piątek po początku");
  // Kontrola: ze zwykłym zachodem (średnie szerokości) tak samo – okno przez
  // prawie tydzień, sobota w ciszy.
  const plain: PauseWindow[] = [{
    ...w[0],
    place: { latitude: 50, longitude: 20 },
  }];
  assert(pausedAt(plain, at("2026-06-20T12:00:00Z")));
});
