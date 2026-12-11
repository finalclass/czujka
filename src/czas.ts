/**
 * Czas czujki w strefie IANA: harmonogram o stałych godzinach (`o`) i okno
 * ciszy (`[czujka.cisza]`: godziny i dni aktywności, opcjonalnie szabat od
 * zachodu słońca w piątek do zachodu w sobotę). Wszystko liczone bezstanowo z
 * chwili `now`, więc zmiana czasu (DST) ani zmiana strefy w konfiguracji nie
 * zostawia po sobie niczego do naprawiania.
 */
import { ConfigError } from "./types.ts";
import { onlyKeys } from "./validate.ts";

const DAY_MS = 86_400_000;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export interface Slot {
  /** Minuta doby czasu lokalnego. */
  minute: number;
  /** Dni tygodnia (0 = niedziela … 6 = sobota). */
  days: number[];
}

export interface Schedule {
  zone: string;
  slots: Slot[];
}

export interface Sabbath {
  latitude: number;
  longitude: number;
  /** Cisza zaczyna się tyle minut przed zachodem w piątek i kończy tyle po zachodzie w sobotę. */
  marginMinutes: number;
}

export interface Quiet {
  zone: string;
  /** Minuty od północy czasu lokalnego: od (włącznie) do (wyłącznie). */
  activeFrom: number;
  activeTo: number;
  /** Dni aktywności (0 = niedziela … 6 = sobota). */
  days: number[];
  sabbath?: Sabbath;
}

export interface QuietState {
  until: number;
  reason: "poza godzinami" | "szabat";
  /** Końca nie da się przewidzieć; `until` to chwila ponownego sprawdzenia. */
  unknown?: true;
}

// ---------------------------------------------------------------- parsowanie

const DAY_NAMES: Record<string, number> = {
  nd: 0,
  pn: 1,
  wt: 2,
  sr: 3,
  cz: 4,
  pt: 5,
  sb: 6,
};
export const DAY_LABELS = ["nd", "pn", "wt", "śr", "cz", "pt", "sb"];

export function validZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function dayName(raw: string, where: string): number {
  const key = raw.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  // Tylko własne klucze: `constructor` czy `toString` to nie dni tygodnia.
  const day = Object.hasOwn(DAY_NAMES, key) ? DAY_NAMES[key] : undefined;
  if (day === undefined) {
    throw new ConfigError(
      `${where}: nieznany dzień „${raw}” (pn wt sr cz pt sb nd)`,
    );
  }
  return day;
}

/** `pn-pt`, `sb,nd`, `pt-pn` (zakres przez niedzielę) → posortowane dni. */
export function parseDays(text: string, where: string): number[] {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const range = part.trim().split("-");
    if (range.length === 1) {
      out.add(dayName(range[0], where));
    } else if (range.length === 2) {
      const from = dayName(range[0].trim(), where);
      const to = dayName(range[1].trim(), where);
      for (let d = from;; d = (d + 1) % 7) {
        out.add(d);
        if (d === to) break;
      }
    } else {
      throw new ConfigError(`${where}: zły zakres dni „${part.trim()}”`);
    }
  }
  return [...out].sort();
}

export function parseClock(
  text: string,
  where: string,
  allowEnd = false,
): number {
  const m = /^(\d{2}):(\d{2})$/.exec(text);
  const minute = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  if (
    !m || Number(m[2]) > 59 || minute > 24 * 60 ||
    (minute === 24 * 60 && !allowEnd)
  ) {
    throw new ConfigError(`${where}: godzina w formacie GG:MM, np. "07:30"`);
  }
  return minute;
}

/** `o = ["07:00", "pn-pt 16:00"]` w strefie czujki. */
export function parseSchedule(value: unknown, zone: string): Schedule {
  if (!Array.isArray(value) || !value.length || value.length > 48) {
    throw new ConfigError(
      `o: lista godzin (1–48), np. ["07:00", "pn-pt 16:00"]`,
    );
  }
  const slots = value.map((entry): Slot => {
    if (typeof entry !== "string") {
      throw new ConfigError(`o: każdy wpis to napis, np. "pn-pt 16:00"`);
    }
    const parts = entry.trim().split(/\s+/);
    if (parts.length > 2) throw new ConfigError(`o: zły wpis „${entry}”`);
    const clock = parts.at(-1)!;
    return {
      minute: parseClock(clock, "o"),
      days: parts.length === 2 ? parseDays(parts[0], "o") : ALL_DAYS,
    };
  });
  slots.sort((a, b) => a.minute - b.minute);
  return { zone, slots };
}

function parseDayList(value: unknown, where: string): number[] {
  const list = typeof value === "string" ? [value] : value;
  if (
    !Array.isArray(list) || !list.length ||
    !list.every((v) => typeof v === "string")
  ) {
    throw new ConfigError(`${where}: np. "pn-pt" albo ["pn-czw", "nd"]`);
  }
  return [...new Set(list.flatMap((v) => parseDays(v, where)))].sort();
}

/** `[czujka.cisza]`: `godziny`, `dni`, `szabat = { szerokosc, dlugosc, margines }`. */
export function parseQuiet(value: unknown, zone: string): Quiet {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError("cisza: użyj [czujka.cisza]");
  }
  const r = value as Record<string, unknown>;
  onlyKeys(r, ["godziny", "dni", "szabat"], "cisza");
  if (r.typ !== undefined) throw new ConfigError("cisza: nieznane pole typ");
  if (r.godziny === undefined && r.dni === undefined && !r.szabat) {
    throw new ConfigError("cisza: podaj godziny, dni albo szabat");
  }
  let activeFrom = 0;
  let activeTo = 24 * 60;
  if (r.godziny !== undefined) {
    const m = typeof r.godziny === "string"
      ? /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(r.godziny.trim())
      : null;
    if (!m) {
      throw new ConfigError(`cisza.godziny: np. "06:00-22:00"`);
    }
    activeFrom = parseClock(m[1], "cisza.godziny");
    activeTo = parseClock(m[2], "cisza.godziny", true);
    if (activeFrom >= activeTo) {
      throw new ConfigError(
        "cisza.godziny: początek przed końcem, w obrębie jednej doby",
      );
    }
  }
  const days = r.dni === undefined
    ? ALL_DAYS
    : parseDayList(r.dni, "cisza.dni");
  const quiet: Quiet = { zone, activeFrom, activeTo, days };
  if (r.szabat !== undefined) {
    const s = r.szabat as Record<string, unknown>;
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      throw new ConfigError("cisza.szabat: tabela { szerokosc, dlugosc }");
    }
    onlyKeys(s, ["szerokosc", "dlugosc", "margines"], "cisza.szabat");
    const margin = s.margines ?? 10;
    if (
      typeof s.szerokosc !== "number" || Math.abs(s.szerokosc) > 66 ||
      typeof s.dlugosc !== "number" || Math.abs(s.dlugosc) > 180 ||
      typeof margin !== "number" || !Number.isInteger(margin) || margin < 0 ||
      margin > 120 || s.typ !== undefined
    ) {
      throw new ConfigError(
        "cisza.szabat: szerokosc (do ±66), dlugosc (do ±180), margines w minutach (0–120)",
      );
    }
    quiet.sabbath = {
      latitude: s.szerokosc,
      longitude: s.dlugosc,
      marginMinutes: margin,
    };
  }
  const problem = quietProblem(quiet, new Date().getUTCFullYear());
  if (problem) throw new ConfigError(problem);
  return quiet;
}

// ---------------------------------------------------------------- obliczenia

/** Najbliższy slot harmonogramu ściśle po `after`. */
export function nextSlot(schedule: Schedule, after: number): number {
  const local = localParts(after, schedule.zone);
  // Do 8 dni naprzód, z zapasem na przesunięcia stref; każdy slot ma dzień.
  for (let d = -1; d <= 8; d++) {
    const date = shiftDate(local, d);
    let best = Infinity;
    for (const slot of schedule.slots) {
      if (!slot.days.includes(date.weekday)) continue;
      const t = zonedTime(date, slot.minute, schedule.zone);
      if (t > after && t < best) best = t;
    }
    if (best < Infinity) return best;
  }
  throw new Error("Harmonogram nie ma żadnego terminu.");
}

/** Gdy końca ciszy nie da się przewidzieć, demon sprawdza ją ponownie po tym czasie. */
export const QUIET_RECHECK_MS = 15 * 60_000;
/**
 * Dalej niż tyle naprzód koniec ciszy uznajemy za nieprzewidywalny: dwa pełne
 * tygodnie z zapasem, bo zmiana czasu może pominąć okno aktywności w jednym
 * tygodniu (np. niedzielne 02:15–02:45 w wiosennej luce), a w następnym okno
 * znów jest.
 */
const QUIET_HORIZON_MS = 15 * DAY_MS;

/**
 * Powód ciszy w chwili `t` albo `null`, gdy czujka może działać. Sama decyzja,
 * bez przewidywania końca; nigdy nie rzuca wyjątku.
 */
export function quietReason(
  quiet: Quiet,
  t: number,
): QuietState["reason"] | null {
  const local = localParts(t, quiet.zone);
  if (quiet.sabbath) {
    for (const w of sabbathWindows(quiet, local)) {
      if (t >= w.start && t < w.end) return "szabat";
    }
  }
  const minutes = local.hour * 60 + local.minute;
  if (
    !quiet.days.includes(local.weekday) || minutes < quiet.activeFrom ||
    minutes >= quiet.activeTo
  ) return "poza godzinami";
  return null;
}

/**
 * Pierwsza chwila od `now`, w której czujka może działać (`now`, gdy już
 * może), albo `null`, gdy nie da się jej wyznaczyć w horyzoncie dwóch tygodni
 * (np. godziny aktywności w całości w szabat). Kandydaci to każde wystąpienie
 * początku godzin aktywności dziś i jutro (przy cofnięciu zegara godzina
 * występuje dwa razy), chwila zmiany czasu (po cofnięciu zegara okno może się
 * otworzyć drugi raz w środku) i końce szabatu; każdy jest sprawdzany przez
 * {@link quietReason}, więc dziwne przejścia stref nie dają błędnego końca.
 */
export function quietEnd(quiet: Quiet, now: number): number | null {
  let t = now;
  for (let i = 0; i < 200 && t - now <= QUIET_HORIZON_MS; i++) {
    if (!quietReason(quiet, t)) return t;
    const local = localParts(t, quiet.zone);
    const candidates = [
      ...zonedTimes(local, quiet.activeFrom, quiet.zone),
      ...zonedTimes(shiftDate(local, 1), quiet.activeFrom, quiet.zone),
    ];
    const change = nextOffsetChange(t, quiet.zone);
    if (change !== null) candidates.push(change);
    if (quiet.sabbath) {
      for (const w of sabbathWindows(quiet, local)) candidates.push(w.end);
    }
    const ahead = candidates.filter((c) => c > t);
    // Brak kandydata naprzód (nie powinno się zdarzyć): krok o kwadrans, by
    // nie utknąć.
    t = ahead.length ? Math.min(...ahead) : t + QUIET_RECHECK_MS;
  }
  return null;
}

/**
 * `null`, gdy w chwili `now` czujka może działać; inaczej powód i koniec
 * ciszy. Gdy końca nie da się przewidzieć, `until` to `now` +
 * {@link QUIET_RECHECK_MS}, a `unknown` jest ustawione. Nigdy nie rzuca.
 */
export function quietState(quiet: Quiet, now: number): QuietState | null {
  const reason = quietReason(quiet, now);
  if (!reason) return null;
  const end = quietEnd(quiet, now);
  return end === null
    ? { until: now + QUIET_RECHECK_MS, reason, unknown: true }
    : { until: end, reason };
}

/**
 * Okna szabatu (od zachodu w piątek minus margines do zachodu w sobotę plus
 * margines), które mogą obejmować dzień `local`: ostatniego piątku nie później
 * niż dziś i następnego. Obowiązywanie sprawdza się porównaniem chwili z
 * pełnym przedziałem, więc margines sięgający niedzieli też działa.
 */
function sabbathWindows(
  quiet: Quiet,
  local: LocalDate,
): { start: number; end: number }[] {
  const sabbath = quiet.sabbath!;
  const margin = sabbath.marginMinutes * 60_000;
  const back = (local.weekday + 2) % 7;
  return [-back, 7 - back].map((offset) => {
    const fri = shiftDate(local, offset);
    const sat = shiftDate(local, offset + 1);
    return {
      start: safeSunset(fri, quiet) - margin,
      end: safeSunset(sat, quiet) + margin,
    };
  });
}

/**
 * Zachód słońca albo, gdy go nie ma (konfiguracja tego nie dopuszcza, ale
 * demon nie może przez to stanąć), 18:00 czasu lokalnego tego dnia.
 */
function safeSunset(date: LocalDate, quiet: Quiet): number {
  try {
    return sunsetUtc(date.year, date.month, date.day, quiet.sabbath!);
  } catch {
    return zonedTime(date, 18 * 60, quiet.zone);
  }
}

/**
 * Błąd konfiguracji ciszy, której nie da się spełnić: w jakimś dniu roku nie
 * ma zachodu słońca albo przez dwa tygodnie od któregoś tygodnia roku czujka nie ma
 * ani chwili aktywności (np. godziny w całości w szabat). Sprawdza rok `year`
 * tydzień po tygodniu; `null`, gdy wszystko w porządku.
 */
export function quietProblem(quiet: Quiet, year: number): string | null {
  if (quiet.sabbath) {
    for (let d = 0; d < 366; d++) {
      const date = new Date(Date.UTC(year, 0, 1 + d));
      try {
        sunsetUtc(
          date.getUTCFullYear(),
          date.getUTCMonth() + 1,
          date.getUTCDate(),
          quiet.sabbath,
        );
      } catch {
        return `cisza.szabat: w tym miejscu słońce nie zachodzi (np. ${
          date.toISOString().slice(0, 10)
        }); wybierz miejsce bliżej równika`;
      }
    }
  }
  for (let week = 0; week < 53; week++) {
    const from = Date.UTC(year, 0, 1 + 7 * week);
    if (quietEnd(quiet, from) === null) {
      return `cisza: od ${
        new Date(from).toISOString().slice(0, 10)
      } przez dwa tygodnie czujka nie miałaby ani chwili aktywności (np. godziny w całości w szabat)`;
    }
  }
  return null;
}

/**
 * Zachód słońca (UTC, ms) dla daty kalendarzowej i współrzędnych, algorytm
 * NOAA (dokładność ok. 1 min na średnich szerokościach). Data jest datą
 * zachodu w UTC, co dla Europy i Bliskiego Wschodu pokrywa się z datą lokalną.
 */
export function sunsetUtc(
  year: number,
  month: number,
  day: number,
  place: { latitude: number; longitude: number },
): number {
  const midnight = Date.UTC(year, month - 1, day);
  let minutes = 720 - 4 * place.longitude;
  for (let i = 0; i < 3; i++) {
    const t = midnight + minutes * 60_000;
    const jc = (t / DAY_MS + 2440587.5 - 2451545) / 36525;
    const { declination, equationOfTime } = solar(jc);
    const lat = rad(place.latitude);
    const cosHa = Math.cos(rad(90.833)) /
        (Math.cos(lat) * Math.cos(declination)) -
      Math.tan(lat) * Math.tan(declination);
    if (cosHa < -1 || cosHa > 1) {
      throw new Error("Brak zachodu słońca dla tych współrzędnych.");
    }
    const hourAngle = deg(Math.acos(cosHa));
    minutes = 720 - 4 * place.longitude - equationOfTime + 4 * hourAngle;
  }
  return Math.round(midnight + minutes * 60_000);
}

function solar(jc: number): { declination: number; equationOfTime: number } {
  const l0 = mod(280.46646 + jc * (36000.76983 + jc * 0.0003032), 360);
  const m = 357.52911 + jc * (35999.05029 - 0.0001537 * jc);
  const e = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc);
  const c = Math.sin(rad(m)) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) +
    Math.sin(rad(2 * m)) * (0.019993 - 0.000101 * jc) +
    Math.sin(rad(3 * m)) * 0.000289;
  const omega = 125.04 - 1934.136 * jc;
  const apparent = l0 + c - 0.00569 - 0.00478 * Math.sin(rad(omega));
  const meanObliquity = 23 +
    (26 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60) /
      60;
  const obliquity = meanObliquity + 0.00256 * Math.cos(rad(omega));
  const declination = Math.asin(
    Math.sin(rad(obliquity)) * Math.sin(rad(apparent)),
  );
  const y = Math.tan(rad(obliquity / 2)) ** 2;
  const equationOfTime = 4 * deg(
    y * Math.sin(2 * rad(l0)) - 2 * e * Math.sin(rad(m)) +
      4 * e * y * Math.sin(rad(m)) * Math.cos(2 * rad(l0)) -
      0.5 * y * y * Math.sin(4 * rad(l0)) -
      1.25 * e * e * Math.sin(2 * rad(m)),
  );
  return { declination, equationOfTime };
}

export interface LocalDate {
  year: number;
  month: number;
  day: number;
  /** 0 = niedziela … 6 = sobota. */
  weekday: number;
}

interface LocalParts extends LocalDate {
  hour: number;
  minute: number;
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = FORMATTERS.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    FORMATTERS.set(zone, f);
  }
  return f;
}

function rawParts(ms: number, zone: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(new Date(ms))) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  out.hour %= 24;
  return out;
}

export function localParts(ms: number, zone: string): LocalParts {
  const p = rawParts(ms, zone);
  return {
    year: p.year,
    month: p.month,
    day: p.day,
    hour: p.hour,
    minute: p.minute,
    weekday: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(),
  };
}

/** Lokalny zapis chwili, np. `2026-12-11 07:00 (Europe/Warsaw)`. */
export function formatLocal(ms: number, zone: string): string {
  const p = localParts(ms, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${
    two(p.minute)
  } (${zone})`;
}

function offsetMs(ms: number, zone: string): number {
  const v = rawParts(ms, zone);
  const asUtc = Date.UTC(
    v.year,
    v.month - 1,
    v.day,
    v.hour,
    v.minute,
    v.second,
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

export function shiftDate(local: LocalDate, days: number): LocalDate {
  const d = new Date(Date.UTC(local.year, local.month - 1, local.day + days));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
  };
}

/**
 * Wszystkie chwile UTC lokalnej daty i minuty doby, rosnąco: dwie przy
 * godzinie powtórzonej po cofnięciu zegara, jedna zwykle, a przy godzinie
 * nieistniejącej (luka przy przestawieniu naprzód) chwila zaraz po zmianie.
 */
function zonedTimes(
  date: LocalDate,
  minuteOfDay: number,
  zone: string,
): number[] {
  const { exact, candidates } = zonedSearch(date, minuteOfDay, zone);
  return exact.length ? exact : [Math.max(...candidates)];
}

/**
 * Pierwsze i ostatnie wystąpienie lokalnej daty i minuty doby. Przy godzinie
 * powtórzonej (cofnięcie zegara) to dwie różne chwile, zwykle ta sama. Przy
 * godzinie nieistniejącej (luka przy przestawieniu naprzód) obie to chwila
 * przestawienia: lokalny termin z luki „mija” właśnie wtedy.
 */
export function zonedRange(
  date: LocalDate,
  minuteOfDay: number,
  zone: string,
): { first: number; last: number } {
  const { exact, candidates } = zonedSearch(date, minuteOfDay, zone);
  if (exact.length) return { first: exact[0], last: exact.at(-1)! };
  const change = nextOffsetChange(Math.min(...candidates), zone) ??
    Math.max(...candidates);
  return { first: change, last: change };
}

function zonedSearch(
  date: LocalDate,
  minuteOfDay: number,
  zone: string,
): { exact: number[]; candidates: number[] } {
  const guess = Date.UTC(date.year, date.month - 1, date.day, 0, minuteOfDay);
  // Szukana chwila leży w [guess − 14 h, guess + 12 h] (skrajne przesunięcia
  // stref). Przesunięcia sprawdzane co 3 h w szerszym przedziale ±18 h, więc
  // zmiana czasu w pobliżu daje przesunięcia z obu jej stron, także w
  // strefach o dużym (UTC+13) czy ujemnym przesunięciu.
  const candidates = new Set<number>();
  for (let h = -18; h <= 18; h += 3) {
    candidates.add(guess - offsetMs(guess + h * 3_600_000, zone));
  }
  const exact = [...candidates].filter((t) => t + offsetMs(t, zone) === guess);
  return { exact: exact.sort((a, b) => a - b), candidates: [...candidates] };
}

/**
 * Najbliższa zmiana przesunięcia strefy (zmiana czasu) w ciągu doby po `t`,
 * z dokładnością do minuty, albo `null`, gdy jej nie ma.
 */
function nextOffsetChange(t: number, zone: string): number | null {
  let lo = t - (t % 60_000);
  let hi = lo + DAY_MS + 2 * 3_600_000;
  const before = offsetMs(lo, zone);
  if (offsetMs(hi, zone) === before) return null;
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (offsetMs(mid, zone) === before) lo = mid;
    else hi = mid;
  }
  return hi;
}

/**
 * Chwila UTC dla lokalnej daty i minuty doby, deterministycznie: godzina
 * powtórzona przy cofnięciu zegara to jej pierwsze wystąpienie, a godzina
 * nieistniejąca przy przestawieniu naprzód – chwila zaraz po przestawieniu
 * (np. 02:30 → 03:30). Ten sam lokalny termin daje zawsze tę samą chwilę.
 */
export function zonedTime(
  date: LocalDate,
  minuteOfDay: number,
  zone: string,
): number {
  return zonedTimes(date, minuteOfDay, zone)[0];
}

function rad(d: number): number {
  return d * Math.PI / 180;
}

function deg(r: number): number {
  return r * 180 / Math.PI;
}

function mod(a: number, n: number): number {
  return ((a % n) + n) % n;
}

// ---------------------------------------------------------------- opisy

function clockText(minute: number): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(Math.floor(minute / 60))}:${two(minute % 60)}`;
}

function daysText(days: number[]): string {
  if (days.length === 7) return "codziennie";
  // Kolejność od poniedziałku.
  return [1, 2, 3, 4, 5, 6, 0].filter((d) => days.includes(d))
    .map((d) => DAY_LABELS[d]).join(",");
}

/** Np. „o 07:00 codziennie; 13:00 pn,wt (Europe/Warsaw)”. */
export function describeSchedule(schedule: Schedule): string {
  return `o ${
    schedule.slots.map((s) => `${clockText(s.minute)} ${daysText(s.days)}`)
      .join("; ")
  } (${schedule.zone})`;
}

/** Np. „aktywna 07:00–22:00 pn,wt,śr,cz,pt; szabat (margines 10 min) (Europe/Warsaw)”. */
export function describeQuiet(quiet: Quiet): string {
  const parts = [
    `aktywna ${clockText(quiet.activeFrom)}–${clockText(quiet.activeTo)} ${
      daysText(quiet.days)
    }`,
  ];
  if (quiet.sabbath) {
    parts.push(
      `cisza w szabat (od zachodu w piątek do zachodu w sobotę, margines ${quiet.sabbath.marginMinutes} min)`,
    );
  }
  return `${parts.join("; ")} (${quiet.zone})`;
}
