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

function dayName(raw: string, where: string): number {
  const key = raw.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const day = DAY_NAMES[key];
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

function parseClock(text: string, where: string, allowEnd = false): number {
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

/** `null`, gdy w chwili `now` czujka może działać; inaczej koniec ciszy. */
export function quietState(quiet: Quiet, now: number): QuietState | null {
  let t = now;
  let reason: QuietState["reason"] | null = null;
  for (let i = 0; i < 40; i++) {
    const local = localParts(t, quiet.zone);
    const window = quiet.sabbath ? sabbathWindow(quiet, local) : null;
    let next: number | null = null;
    if (window && t >= window.start && t < window.end) {
      next = window.end;
      reason ??= "szabat";
    } else {
      const minutes = local.hour * 60 + local.minute;
      const today = quiet.days.includes(local.weekday);
      if (today && minutes < quiet.activeFrom) {
        next = zonedTime(local, quiet.activeFrom, quiet.zone);
      } else if (!today || minutes >= quiet.activeTo) {
        next = zonedTime(shiftDate(local, 1), quiet.activeFrom, quiet.zone);
      }
      if (next !== null) reason ??= "poza godzinami";
    }
    if (next === null) return reason ? { until: t, reason } : null;
    // Zawsze naprzód (zabezpieczenie przed dziwnymi przejściami stref).
    t = next > t ? next : t + 60_000;
  }
  throw new Error("Nie udało się wyznaczyć końca ciszy.");
}

function sabbathWindow(
  quiet: Quiet,
  local: LocalParts,
): { start: number; end: number } | null {
  const sabbath = quiet.sabbath!;
  let friday: number;
  if (local.weekday === 5) friday = 0;
  else if (local.weekday === 6) friday = -1;
  else return null;
  const fri = shiftDate(local, friday);
  const sat = shiftDate(local, friday + 1);
  const margin = sabbath.marginMinutes * 60_000;
  return {
    start: sunsetUtc(fri.year, fri.month, fri.day, sabbath) - margin,
    end: sunsetUtc(sat.year, sat.month, sat.day, sabbath) + margin,
  };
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

interface LocalDate {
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

function shiftDate(local: LocalDate, days: number): LocalDate {
  const d = new Date(Date.UTC(local.year, local.month - 1, local.day + days));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
  };
}

/**
 * Chwila UTC dla lokalnej daty i minuty doby, deterministycznie: godzina
 * powtórzona przy cofnięciu zegara to jej pierwsze wystąpienie, a godzina
 * nieistniejąca przy przestawieniu naprzód – chwila zaraz po przestawieniu
 * (np. 02:30 → 03:30). Ten sam lokalny termin daje zawsze tę samą chwilę.
 */
function zonedTime(date: LocalDate, minuteOfDay: number, zone: string): number {
  const guess = Date.UTC(date.year, date.month - 1, date.day, 0, minuteOfDay);
  const candidates = new Set<number>();
  for (const probe of [guess - DAY_MS / 2, guess, guess + DAY_MS / 2]) {
    candidates.add(guess - offsetMs(probe, zone));
  }
  const exact = [...candidates].filter((t) => t + offsetMs(t, zone) === guess);
  if (exact.length) return Math.min(...exact);
  // Luka przy przestawieniu naprzód: lokalnie ta sama „ściana zegara” po zmianie.
  return Math.max(...candidates);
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
