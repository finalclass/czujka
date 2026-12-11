/**
 * Cotygodniowe okna ciszy (`[[okno_ciszy]]` w pliku bota albo
 * `[[czujka.okno_ciszy]]` w czujce): w oknie czujka zbiera zdarzenia jak
 * zwykle, ale nie budzi wątku; dostawy czekają do końca okna. Granice okna to
 * dzień tygodnia plus stała godzina albo zachód słońca z przesunięciem,
 * liczone bezstanowo w strefie okna, więc zmiana czasu niczego nie psuje.
 */
import {
  DAY_LABELS,
  dayName,
  formatLocal,
  type LocalDate,
  localParts,
  parseClock,
  shiftDate,
  sunsetUtc,
  validZone,
  zonedRange,
} from "./czas.ts";
import { ConfigError } from "./types.ts";
import { onlyKeys } from "./validate.ts";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
/** Jak daleko w przód szukać końca i następnego okna. */
const HORIZON_MS = 15 * DAY_MS;

/** Granica okna: dzień tygodnia i stała godzina albo zachód z przesunięciem. */
export interface PauseEdge {
  /** 0 = niedziela … 6 = sobota. */
  day: number;
  /** Minuta doby czasu lokalnego. */
  minute?: number;
  /** Przesunięcie względem zachodu słońca w minutach (ujemne = przed). */
  sunset?: number;
}

export interface PauseWindow {
  zone: string;
  place?: { latitude: number; longitude: number };
  from: PauseEdge;
  to: PauseEdge;
}

/** Przedział czasu: od `start` (włącznie) do `end` (wyłącznie), ms UTC. */
export interface Interval {
  start: number;
  end: number;
}

// ---------------------------------------------------------------- konfiguracja

function parseEdge(
  value: unknown,
  where: string,
): PauseEdge {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(
      `${where}: tabela { dzien = "pt", godzina = "18:00" } albo { dzien = "pt", zachod = -20 }`,
    );
  }
  const r = value as Record<string, unknown>;
  onlyKeys(r, ["dzien", "godzina", "zachod"], where);
  if (r.typ !== undefined) throw new ConfigError(`${where}: nieznane pole typ`);
  if (typeof r.dzien !== "string") {
    throw new ConfigError(`${where}: dzien, np. "pt" (pn wt sr cz pt sb nd)`);
  }
  const edge: PauseEdge = { day: dayName(r.dzien.trim(), where) };
  if ((r.godzina === undefined) === (r.zachod === undefined)) {
    throw new ConfigError(
      `${where}: podaj dokładnie jedno z pól godzina albo zachod`,
    );
  }
  if (r.godzina !== undefined) {
    if (typeof r.godzina !== "string") {
      throw new ConfigError(`${where}: godzina w formacie GG:MM, np. "07:30"`);
    }
    edge.minute = parseClock(r.godzina.trim(), `${where}.godzina`);
  } else {
    if (
      typeof r.zachod !== "number" || !Number.isInteger(r.zachod) ||
      Math.abs(r.zachod) > 720
    ) {
      throw new ConfigError(
        `${where}.zachod: przesunięcie względem zachodu słońca w pełnych minutach (od -720 do 720)`,
      );
    }
    edge.sunset = r.zachod;
  }
  return edge;
}

function parseWindow(value: unknown, where: string): PauseWindow {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`${where}: użyj tabeli [[okno_ciszy]]`);
  }
  const r = value as Record<string, unknown>;
  onlyKeys(r, ["strefa", "szerokosc", "dlugosc", "od", "do"], where);
  if (r.typ !== undefined) throw new ConfigError(`${where}: nieznane pole typ`);
  if (!validZone(r.strefa)) {
    throw new ConfigError(
      `${where}: strefa wymagana, nazwa IANA, np. "Europe/Berlin"`,
    );
  }
  if (r.od === undefined || r.do === undefined) {
    throw new ConfigError(`${where}: podaj od i do`);
  }
  const window: PauseWindow = {
    zone: r.strefa,
    from: parseEdge(r.od, `${where}.od`),
    to: parseEdge(r.do, `${where}.do`),
  };
  const hasPlace = r.szerokosc !== undefined || r.dlugosc !== undefined;
  if (hasPlace) {
    if (
      typeof r.szerokosc !== "number" || Math.abs(r.szerokosc) > 90 ||
      typeof r.dlugosc !== "number" || Math.abs(r.dlugosc) > 180
    ) {
      throw new ConfigError(
        `${where}: szerokosc (od -90 do 90) i dlugosc (od -180 do 180) w stopniach, obie naraz`,
      );
    }
    window.place = { latitude: r.szerokosc, longitude: r.dlugosc };
  }
  if (
    (window.from.sunset !== undefined || window.to.sunset !== undefined) &&
    !window.place
  ) {
    throw new ConfigError(
      `${where}: zachod wymaga współrzędnych miejsca (szerokosc, dlugosc)`,
    );
  }
  if (
    window.from.day === window.to.day &&
    window.from.minute === window.to.minute &&
    window.from.sunset === window.to.sunset
  ) {
    throw new ConfigError(`${where}: okno puste (od i do są takie same)`);
  }
  return window;
}

/**
 * Lista okien ciszy z TOML-a (tablica tabel). Pusta lista jest dozwolona: w
 * czujce wyłącza okna z pliku bota. Rzuca {@link ConfigError}, także gdy
 * okien nie da się spełnić w bieżącym albo następnym roku.
 */
export function parsePauses(
  value: unknown,
  where = "okno_ciszy",
  year = new Date().getUTCFullYear(),
): PauseWindow[] {
  if (!Array.isArray(value)) {
    throw new ConfigError(
      `${where}: lista okien, np. [[${where}]] z polami strefa, od, do`,
    );
  }
  const windows = value.map((w, i) => parseWindow(w, `${where}[${i + 1}]`));
  for (const y of [year, year + 1]) {
    const problem = pauseProblem(windows, y, where);
    if (problem) throw new ConfigError(problem);
  }
  return windows;
}

/**
 * Błąd okien, których nie da się spełnić w roku `year`: zachód słońca nie
 * występuje któregoś dnia, długość okna skacze między kilkoma godzinami a
 * prawie tygodniem (koniec raz przed, raz po początku tego samego dnia) albo
 * okna razem nie zostawiają w jakimś tygodniu ani chwili poza ciszą.
 */
export function pauseProblem(
  windows: PauseWindow[],
  year: number,
  where = "okno_ciszy",
): string | null {
  for (const [i, w] of windows.entries()) {
    const name = `${where}[${i + 1}]`;
    if (w.place && (w.from.sunset !== undefined || w.to.sunset !== undefined)) {
      for (let d = 0; d < 366; d++) {
        const date = shiftDate(
          { year, month: 1, day: 1, weekday: 0 },
          d,
        );
        try {
          localSunset(date, w.place, w.zone);
        } catch {
          return `${name}: w tym miejscu słońce nie zawsze zachodzi (np. ${
            isoDate(date)
          }); wybierz godzinę zamiast zachodu albo miejsce bliżej równika`;
        }
      }
    }
    const lengths = instances(
      w,
      Date.UTC(year, 0, 1),
      Date.UTC(year + 1, 0, 1),
    ).map((x) => x.end - x.start);
    if (Math.max(...lengths) - Math.min(...lengths) > 2 * DAY_MS) {
      return `${name}: koniec okna wypada raz przed, raz po jego początku (długość skacze o prawie tydzień); ustaw granice jednoznacznie`;
    }
  }
  for (let week = 0; week < 53; week++) {
    const from = Date.UTC(year, 0, 1 + 7 * week);
    if (activeMs(windows, from, from + WEEK_MS) <= 0) {
      return `${where}: od ${
        new Date(from).toISOString().slice(0, 10)
      } przez tydzień okna ciszy nie zostawiają ani chwili pracy`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- obliczenia

/**
 * Zachód słońca w lokalnej dacie strefy `zone`. Algorytm liczy zachód dla
 * daty UTC, więc sprawdza datę dzień wcześniej, tę samą i dzień później i
 * bierze tę, której zachód wypada lokalnie w `date`. Rzuca, gdy słońce tego
 * dnia nie zachodzi.
 */
export function localSunset(
  date: LocalDate,
  place: { latitude: number; longitude: number },
  zone: string,
): number {
  for (const shift of [0, -1, 1]) {
    const d = shiftDate(date, shift);
    let t: number;
    try {
      t = sunsetUtc(d.year, d.month, d.day, place);
    } catch {
      continue;
    }
    const local = localParts(t, zone);
    if (
      local.year === date.year && local.month === date.month &&
      local.day === date.day
    ) return t;
  }
  throw new Error(
    `Brak zachodu słońca ${isoDate(date)} w miejscu okna ciszy.`,
  );
}

/**
 * Chwila granicy okna w lokalnej dacie. Godzina powtórzona przy cofnięciu
 * zegara: początek to jej pierwsze wystąpienie, koniec – ostatnie (cisza
 * raczej dłuższa niż krótsza). Godzina z luki przy przestawieniu naprzód to
 * chwila przestawienia. Gdy zachodu nie ma (konfiguracja tego nie przepuszcza,
 * ale demon nie może stanąć), okno się wydłuża: zachód leży gdzieś w tej
 * dobie, więc początek to najwcześniejsza możliwa chwila (północ tej daty plus
 * przesunięcie), a koniec – najpóźniejsza (północ następnej daty plus
 * przesunięcie). Lepiej cisza niż wybudzenie.
 */
function edgeAt(
  w: PauseWindow,
  edge: PauseEdge,
  date: LocalDate,
  kind: "start" | "end",
): number {
  if (edge.minute !== undefined) {
    const range = zonedRange(date, edge.minute, w.zone);
    return kind === "start" ? range.first : range.last;
  }
  const shift = edge.sunset! * 60_000;
  try {
    return localSunset(date, w.place!, w.zone) + shift;
  } catch {
    return kind === "start"
      ? zonedRange(date, 0, w.zone).first + shift
      : zonedRange(shiftDate(date, 1), 0, w.zone).last + shift;
  }
}

/**
 * Wystąpienia jednego okna, których początek wypada w lokalnych datach
 * od 8 dni przed `from` do `to`: każdy dzień `od` daje początek, a koniec to
 * pierwszy dzień `do` (w ciągu tygodnia) po początku. Przy dwóch stałych
 * godzinach „po” rozstrzyga lokalny zapis (dzień i godzina), nie wyliczone
 * chwile, więc zmiana czasu nie przenosi końca o tydzień; wystąpienie, które
 * przez lukę przy zmianie czasu skurczyło się do zera, odpada. Tak samo przy
 * dwóch przesunięciach względem zachodu tego samego dnia rozstrzyga ich
 * kolejność, także gdy zachodu nie ma.
 */
function instances(w: PauseWindow, from: number, to: number): Interval[] {
  const out: Interval[] = [];
  const first = localParts(from - 8 * DAY_MS, w.zone);
  let date = shiftDate(first, (w.from.day - first.weekday + 7) % 7);
  const gap = (w.to.day - w.from.day + 7) % 7;
  // Kolejność granic znana z zapisu: dwie stałe godziny albo dwa
  // przesunięcia względem zachodu tego samego dnia. Rozstrzyga ona tydzień
  // końca przed podstawieniem chwil zastępczych (brak zachodu).
  const nominal = w.from.minute !== undefined && w.to.minute !== undefined
    ? gap * 1440 + w.to.minute - w.from.minute
    : gap === 0 && w.from.sunset !== undefined && w.to.sunset !== undefined
    ? w.to.sunset - w.from.sunset
    : null;
  for (;;) {
    const start = edgeAt(w, w.from, date, "start");
    if (start >= to) break;
    let end = edgeAt(w, w.to, shiftDate(date, gap), "end");
    if (nominal === null ? end <= start : nominal <= 0) {
      end = edgeAt(w, w.to, shiftDate(date, gap + 7), "end");
    }
    if (end > start) out.push({ start, end });
    date = shiftDate(date, 7);
  }
  return out;
}

/**
 * Scalone przedziały ciszy wszystkich okien, które zachodzą na
 * [`from`, `to`), rosnąco i bez przycinania do zakresu.
 */
export function pauseIntervals(
  windows: PauseWindow[] | undefined,
  from: number,
  to: number,
): Interval[] {
  if (!windows?.length || to <= from) return [];
  const all = windows.flatMap((w) => instances(w, from, to))
    .sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const x of all) {
    const last = merged.at(-1);
    if (last && x.start <= last.end) last.end = Math.max(last.end, x.end);
    else merged.push({ ...x });
  }
  return merged.filter((x) => x.end > from && x.start < to);
}

/** Okno ciszy trwające w chwili `t` (scalone z przyległymi) albo `null`. */
export function pausedAt(
  windows: PauseWindow[] | undefined,
  t: number,
): Interval | null {
  if (!windows?.length) return null;
  return pauseIntervals(windows, t, t + HORIZON_MS)
    .find((x) => x.start <= t && t < x.end) ?? null;
}

/** Najbliższe okno ciszy zaczynające się po `after` (w ciągu 15 dni). */
export function nextPause(
  windows: PauseWindow[] | undefined,
  after: number,
): Interval | null {
  if (!windows?.length) return null;
  return pauseIntervals(windows, after, after + HORIZON_MS)
    .find((x) => x.start > after) ?? null;
}

/** Czas poza ciszą w [`from`, `to`), ms. Bez okien: po prostu `to - from`. */
export function activeMs(
  windows: PauseWindow[] | undefined,
  from: number,
  to: number,
): number {
  return activeWithin(pauseIntervals(windows, from, to), from, to);
}

/**
 * Jak {@link activeMs}, ale z gotowych przedziałów ciszy (z
 * {@link pauseIntervals} dla zakresu obejmującego [`from`, `to`)) – do wielu
 * zapytań bez ponownego liczenia granic.
 */
export function activeWithin(
  intervals: Interval[],
  from: number,
  to: number,
): number {
  if (to <= from) return 0;
  let paused = 0;
  for (const x of intervals) {
    if (x.end <= from || x.start >= to) continue;
    paused += Math.min(x.end, to) - Math.max(x.start, from);
  }
  return to - from - paused;
}

// ---------------------------------------------------------------- opisy

function isoDate(date: LocalDate): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.year}-${two(date.month)}-${two(date.day)}`;
}

function edgeText(edge: PauseEdge): string {
  const day = DAY_LABELS[edge.day];
  if (edge.minute !== undefined) {
    const two = (n: number) => String(n).padStart(2, "0");
    return `${day} ${two(Math.floor(edge.minute / 60))}:${
      two(edge.minute % 60)
    }`;
  }
  const s = edge.sunset!;
  return `${day} zachód${
    s === 0 ? "" : `${s > 0 ? "+" : "−"}${Math.abs(s)} min`
  }`;
}

/** Np. „pt zachód−20 min → sb zachód+60 min (Europe/Berlin)”. */
export function describePauses(windows: PauseWindow[]): string {
  return windows.map((w) =>
    `${edgeText(w.from)} → ${edgeText(w.to)} (${w.zone})`
  ).join("; ");
}

/** Lokalny zapis przedziału w strefie pierwszego okna. */
export function formatInterval(x: Interval, zone: string): string {
  return `${formatLocal(x.start, zone)} → ${formatLocal(x.end, zone)}`;
}
