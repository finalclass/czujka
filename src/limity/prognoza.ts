/**
 * Deterministyczna, ostrożna prognoza zużycia okna do resetu. Czyste funkcje:
 * te same dane i ten sam czas dają ten sam wynik. Każda niepewność (zimny
 * start, brak resetu, nieświeże albo sprzeczne pomiary, za mało historii)
 * kończy się brakiem sygnału – nigdy sygnałem nadwyżki.
 */
import type { Params } from "./konfig.ts";
import type { ClosedSegment, SeenReading, Segment } from "./historia.ts";
import { RESET_TOLERANCE_MS } from "./historia.ts";
import type { Reading } from "./kolektory.ts";
import { activeWithin, pauseIntervals } from "../okna_ciszy.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Ostatnie tyle czasu daje osobne, „bieżące” tempo. */
const RECENT_MS = DAY;
/** Bieżące tempo tylko z co najmniej takiego odcinka. */
const RECENT_MIN_MS = 6 * HOUR;
/** Tempo zamkniętych odcinków tylko z co najmniej takiego odcinka. */
const CLOSED_MIN_MS = DAY;
/** Pomiar z przyszłości ponad tyle (zegar źródła) jest podejrzany. */
const FUTURE_MS = 5 * 60_000;

export type WindowState = "nadwyzka" | "brak" | "wyczerpane" | "nieznany";

/** Bieżący pomiar okna złożony z odczytów kolektorów. */
export interface Measure {
  used: number;
  reset: number | null;
  at: number;
  /** Kolektory, które dały świeży odczyt. */
  sources: string[];
}

export type MeasureResult =
  | { ok: true; measure: Measure }
  | { ok: false; reason: string };

/**
 * Odczyt wiarygodny w chwili `now`: nieoznaczony przez źródło jako nieaktualny,
 * niesprzeczny, nie z przyszłości i nie starszy niż `swiezosc`.
 */
export function trusted(r: Reading, now: number, p: Params): boolean {
  return !r.stale && !r.conflict && r.measuredAt <= now + FUTURE_MS &&
    now - r.measuredAt <= p.freshMs;
}

/**
 * Sprawdza odczyty każdego pomiaru (kolektora) osobno, względem ostatniego
 * przyjętego odczytu tego samego pomiaru – przed połączeniem z innymi
 * kolektorami, bo połączenie (najwyższe zużycie, najstarszy czas) potrafi
 * ukryć sprzeczność albo spadek jednego z nich:
 * - ten sam czas pomiaru, a inne zużycie (ponad `rozbieznosc`) albo inny
 *   termin resetu – sprzeczność: okno bez wiarygodnego pomiaru;
 * - ten sam albo starszy czas pomiaru – odczyt nie obniża zużycia (spóźniona
 *   odpowiedź źródła niczego nie poprawia); starszy z innym terminem resetu
 *   jest nieaktualny.
 * Porównuje się tylko odczyty tego samego konta i tylko wiarygodne
 * (`trusted`): nieświeży odczyt przechodzi bez zmian i nie bierze udziału w
 * połączeniu, więc nie może też unieważnić okna. Niczego nie zapisuje.
 */
export function vet(
  readings: Reading[],
  seen: Record<string, SeenReading> | undefined,
  now: number,
  p: Params,
): { ok: true; readings: Reading[] } | { ok: false; reason: string } {
  const out: Reading[] = [];
  for (const r of readings) {
    const prev = seen?.[r.ref];
    if (
      !prev || !trusted(r, now, p) || prev.account !== (r.account ?? null) ||
      r.measuredAt > prev.at
    ) {
      out.push(r);
      continue;
    }
    const sameReset = r.resetsAt === null || prev.reset === null
      ? r.resetsAt === prev.reset
      : Math.abs(r.resetsAt - prev.reset) <= RESET_TOLERANCE_MS;
    const collector = r.ref.split(":")[0];
    if (r.measuredAt === prev.at) {
      if (!sameReset) {
        return {
          ok: false,
          reason:
            `sprzeczne pomiary kolektora ${collector} (inny termin resetu przy tym samym czasie pomiaru)`,
        };
      }
      if (Math.abs(r.usedPercent - prev.used) > p.tolerance) {
        return {
          ok: false,
          reason: `sprzeczne pomiary kolektora ${collector} (${
            percent(prev.used)
          } i ${percent(r.usedPercent)} z tym samym czasem pomiaru)`,
        };
      }
    } else if (!sameReset) {
      out.push({
        ...r,
        stale: true,
        problem: "odczyt starszy niż poprzedni z tego kolektora",
      });
      continue;
    }
    out.push({ ...r, usedPercent: Math.max(r.usedPercent, prev.used) });
  }
  return { ok: true, readings: out };
}

/**
 * Pomiar okna: najpierw `vet` (każdy kolektor osobno), potem `combine`.
 */
export function measureWindow(
  readings: Reading[],
  seen: Record<string, SeenReading> | undefined,
  now: number,
  p: Params,
): MeasureResult {
  const checked = vet(readings, seen, now, p);
  return checked.ok ? combine(checked.readings, now, p) : checked;
}

/**
 * Łączy odczyty jednego okna z kilku kolektorów (np. dwie maszyny na tym samym
 * koncie). To ta sama pula, więc wartości się porównuje, nigdy nie sumuje.
 */
export function combine(
  readings: Reading[],
  now: number,
  p: Params,
): MeasureResult {
  if (!readings.length) return { ok: false, reason: "brak odczytu" };
  if (readings.some((r) => r.conflict)) {
    return {
      ok: false,
      reason: "sprzeczne pomiary (okno powtórzone w jednej migawce)",
    };
  }
  const fresh = readings.filter((r) => trusted(r, now, p));
  if (!fresh.length) {
    const newest = Math.max(...readings.map((r) => r.measuredAt));
    return {
      ok: false,
      reason: `dane nieświeże (najnowszy pomiar ${
        Math.round((now - newest) / 60_000)
      } min temu${
        readings.some((r) => r.stale && !r.problem)
          ? ", oznaczony jako nieaktualny"
          : ""
      }${
        [...new Set(readings.flatMap((r) => r.problem ?? []))]
          .map((e) => `, ${e}`).join("")
      })`,
    };
  }
  const used = fresh.map((r) => r.usedPercent);
  if (Math.max(...used) - Math.min(...used) > p.tolerance) {
    return {
      ok: false,
      reason: `sprzeczne pomiary (${used.map(percent).join(" / ")})`,
    };
  }
  const resets = fresh.map((r) => r.resetsAt);
  if (resets.some((r) => r === null) && resets.some((r) => r !== null)) {
    return { ok: false, reason: "sprzeczne pomiary (termin resetu)" };
  }
  const known = resets.filter((r): r is number => r !== null);
  if (
    known.length &&
    Math.max(...known) - Math.min(...known) > RESET_TOLERANCE_MS
  ) {
    return { ok: false, reason: "sprzeczne pomiary (różne terminy resetu)" };
  }
  // Ostrożnie: najwyższe zużycie, najwcześniejszy reset, najstarszy czas.
  return {
    ok: true,
    measure: {
      used: Math.max(...used),
      reset: known.length ? Math.min(...known) : null,
      at: Math.min(...fresh.map((r) => r.measuredAt)),
      sources: [...new Set(fresh.map((r) => r.ref.split(":")[0]))],
    },
  };
}

export interface Forecast {
  ok: boolean;
  /**
   * Stan okna: `nieznany` – brak wiarygodnego pomiaru (brak odczytu, dane
   * nieświeże, błąd źródła, sprzeczne pomiary); `wyczerpane` – zużycie sięga
   * bufora; `brak` – limit znany, ale nadwyżki nie da się wykazać;
   * `nadwyzka` – jest (tylko gdy `ok`).
   */
  state: WindowState;
  /** Powód braku sygnału (gdy `ok` = false). */
  reason?: string;
  used?: number;
  reset?: number;
  /** pp na dobę po mnożniku ostrożności. */
  ratePerDay?: number;
  /** Zużycie przewidywane przy resecie. */
  projected?: number;
  /** Rezerwa (pp) ponad bufor, zaokrąglona do prezentacji. */
  reserve?: number;
  /** Rezerwa bez zaokrąglenia: z nią porównuje się próg i liczy budżet. */
  reserveRaw?: number;
  /** Godziny historii bieżącego odcinka i jej pokrycie próbkami. */
  historyHours?: number;
  coverage?: number;
  /** Czas poza ciszą do resetu (tylko przy oknach ciszy). */
  usefulMs?: number;
  /** Początek najbliższej ciszy przed resetem: twardy stop pracy. */
  pauseStart?: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Procent do wyświetlenia: jedno miejsce po przecinku (porównania używają wartości bez zaokrągleń). */
export const percent = (n: number): string => `${round1(n)}%`;

/** Udział czasu odcinka pokryty próbkami (przerwy ponad `gapMs` się nie liczą). */
export function coverage(samples: Segment["samples"], gapMs: number): number {
  if (samples.length < 2) return 0;
  const span = samples[samples.length - 1][0] - samples[0][0];
  if (span <= 0) return 0;
  let covered = 0;
  for (let i = 1; i < samples.length; i++) {
    const gap = samples[i][0] - samples[i - 1][0];
    if (gap <= gapMs) covered += gap;
  }
  return covered / span;
}

/** Długość końcowego odcinka próbek bez przerw dłuższych niż `gapMs`. */
export function continuousTail(
  samples: Segment["samples"],
  gapMs: number,
): number {
  if (!samples.length) return 0;
  let i = samples.length - 1;
  while (i > 0 && samples[i][0] - samples[i - 1][0] <= gapMs) i--;
  return samples[samples.length - 1][0] - samples[i][0];
}

/** Czas poza ciszą między dwiema chwilami, ms (bez okien: zwykła różnica). */
type Span = (from: number, to: number) => number;

/**
 * {@link Span} dla zapytań w [`from`, `to`]; granice okien liczone raz. Bez
 * okien zwykła różnica, także ujemna – rachunek jak bez okien ciszy.
 */
function spanOf(p: Params, from: number, to: number): Span {
  if (!p.pauses?.length) return (a, b) => b - a;
  const intervals = pauseIntervals(p.pauses, from, to);
  return (a, b) => activeWithin(intervals, a, b);
}

/**
 * Przyrost na dobę czasu poza ciszą. Cisza skraca mianownik najwyżej do
 * godziny: przyrost z krótkiej chwili tuż po ciszy nie daje skrajnego tempa.
 * Odcinek w całości w ciszy (zero czasu poza nią) nie mówi nic o tempie:
 * `null`, pomijany.
 */
function rate(
  from: [number, number],
  to: [number, number],
  span: Span,
): number | null {
  const wall = to[0] - from[0];
  const active = span(from[0], to[0]);
  if (active < wall && active <= 0) return null;
  const days = (active < wall ? Math.max(active, Math.min(wall, HOUR)) : wall) /
    DAY;
  return days > 0 ? Math.max(0, (to[1] - from[1]) / days) : 0;
}

/**
 * Tempo zużycia (pp/dobę): największe z trzech – średnia bieżącego odcinka,
 * ostatnia doba, ostatnie zamknięte odcinki – razy mnożnik ostrożności. Całe
 * zaobserwowane zużycie (także równoległe, np. rutyny i prace podjęte po
 * wcześniejszych sygnałach) liczy się razem: to górna estymacja.
 */
export function usageRate(
  seg: Segment,
  closed: ClosedSegment[],
  p: Params,
): number {
  const s = seg.samples;
  const last = s[s.length - 1];
  const recentClosed = closed.slice(-3);
  // Przy oknach ciszy liczy się tylko czas poza nimi (także „ostatnia doba”
  // to doba czasu poza ciszą).
  const span = spanOf(
    p,
    Math.min(s[0][0], ...recentClosed.map((c) => c.start)),
    last[0],
  );
  const rates = [rate(s[0], last, span)];
  const recent = s.find((x) => span(x[0], last[0]) <= RECENT_MS);
  if (recent && span(recent[0], last[0]) >= RECENT_MIN_MS) {
    rates.push(rate(recent, last, span));
  }
  for (const c of recentClosed) {
    if (span(c.start, c.end) >= CLOSED_MIN_MS) {
      rates.push(rate([c.start, c.from], [c.end, c.to], span));
    }
  }
  const known = rates.filter((r): r is number => r !== null);
  // Bez żadnego odcinka z czasem poza ciszą tempo jest nieznane: najgorsze.
  return known.length ? Math.max(...known) * p.margin : Infinity;
}

/** `unknown`: pomiar jest, ale nie opisuje bieżącego okna (np. brak resetu). */
type Raw = Omit<Forecast, "state"> & { unknown?: boolean };

/**
 * Nadaje stan: nieznany (brak wiarygodnego pomiaru), wyczerpane (zużycie
 * sięga bufora), brak nadwyżki (w tym: za mało zapasu albo historii),
 * nadwyżka.
 */
function withState(raw: Raw, measured: boolean, p: Params): Forecast {
  const { unknown, ...f } = raw;
  const state: WindowState = !measured || unknown
    ? "nieznany"
    : f.ok
    ? "nadwyzka"
    : f.used !== undefined && f.used >= 100 - p.buffer
    ? "wyczerpane"
    : "brak";
  return { ...f, state };
}

/**
 * Odczyt sprzeczny z historią: próbka bieżącego odcinka z tym samym czasem
 * pomiaru, ale innym zużyciem (ponad `rozbieznosc`) albo innym terminem
 * resetu. Dwa różne wyniki jednego pomiaru to sprzeczność, nie nowsze dane.
 */
function clash(
  seg: Segment | undefined,
  m: Measure,
  p: Params,
): string | undefined {
  const twins = seg?.samples.filter(([at]) => at === m.at) ?? [];
  if (!twins.length) return undefined;
  if (
    m.reset !== null && Math.abs(seg!.reset - m.reset) > RESET_TOLERANCE_MS
  ) {
    return "sprzeczne pomiary (inny termin resetu przy tym samym czasie pomiaru)";
  }
  const other = twins.find(([, used]) => Math.abs(used - m.used) > p.tolerance);
  return other
    ? `sprzeczne pomiary (${percent(other[1])} i ${
      percent(m.used)
    } z tym samym czasem pomiaru)`
    : undefined;
}

/** Prognoza okna z rolą `prognoza`. */
export function forecast(
  seg: Segment | undefined,
  closed: ClosedSegment[],
  measure: MeasureResult,
  now: number,
  p: Params,
): Forecast {
  return withState(forecastRaw(seg, closed, measure, now, p), measure.ok, p);
}

function forecastRaw(
  seg: Segment | undefined,
  closed: ClosedSegment[],
  measure: MeasureResult,
  now: number,
  p: Params,
): Raw {
  if (!measure.ok) return { ok: false, reason: measure.reason };
  const m = measure.measure;
  const conflict = clash(seg, m, p);
  if (conflict) return { ok: false, unknown: true, reason: conflict };
  const base = { used: m.used };
  if (m.reset === null) {
    return { ok: false, unknown: true, reason: "brak terminu resetu", ...base };
  }
  if (m.reset <= now) {
    return {
      ok: false,
      unknown: true,
      reason: "termin resetu minął, czekam na nowy odczyt",
      ...base,
    };
  }
  const withReset = { ...base, reset: m.reset };
  if (
    !seg || Math.abs(seg.reset - m.reset) > RESET_TOLERANCE_MS ||
    !seg.samples.length
  ) {
    return {
      ok: false,
      reason: "zimny start (brak historii odcinka)",
      ...withReset,
    };
  }
  const s = seg.samples;
  const span = s[s.length - 1][0] - s[0][0];
  // Przy oknach ciszy długość historii to czas poza ciszą: historia spędzona
  // w ciszy nie pokazuje tempa pracy.
  const historySpan = p.pauses?.length
    ? spanOf(p, s[0][0], s[s.length - 1][0])(s[0][0], s[s.length - 1][0])
    : span;
  const cover = coverage(s, p.gapMs);
  const quality = {
    historyHours: round1(historySpan / HOUR),
    coverage: Math.round(cover * 100) / 100,
  };
  if (s.length < p.minSamples || historySpan < p.historyMs) {
    return {
      ok: false,
      reason: `za krótka historia${
        p.pauses?.length ? " poza ciszą" : ""
      } (${quality.historyHours} h, ${s.length} próbek; potrzeba ${
        round1(p.historyMs / HOUR)
      } h i ${p.minSamples})`,
      ...withReset,
      ...quality,
    };
  }
  const tail = continuousTail(s, p.gapMs);
  if (now - s[s.length - 1][0] > p.gapMs) {
    return {
      ok: false,
      reason: `przerwa w historii (ostatnia próbka ${
        Math.round((now - s[s.length - 1][0]) / 60_000)
      } min temu)`,
      ...withReset,
      ...quality,
    };
  }
  // Wymóg ciągłości dotyczy tylko odcinka z przerwą: bez przerwy cała
  // historia jest ciągła, a jej długość sprawdza już `historia`.
  if (tail < span && tail < p.continuityMs) {
    return {
      ok: false,
      reason: `za krótka ciągła historia po przerwie (${
        round1(tail / HOUR)
      } h; potrzeba ${round1(p.continuityMs / HOUR)} h)`,
      ...withReset,
      ...quality,
    };
  }
  if (cover < p.coverage) {
    return {
      ok: false,
      reason:
        `za słabe pokrycie historii (${quality.coverage} < ${p.coverage})`,
      ...withReset,
      ...quality,
    };
  }
  const perDay = usageRate(seg, closed, p);
  if (!Number.isFinite(perDay)) {
    return {
      ok: false,
      reason: "tempo nieznane (historia bez czasu poza ciszą)",
      ...withReset,
      ...quality,
    };
  }
  // Zużycie liczymy od bieżącego pomiaru, nie od ostatniej próbki historii,
  // a przyrost – od chwili tego pomiaru (nie od teraz): czas od pomiaru do
  // teraz też mógł zużywać limit.
  const used = Math.max(m.used, s[s.length - 1][1]);
  const since = Math.min(m.at, s[s.length - 1][0]);
  // Przy oknach ciszy prognoza tylko za czas poza nimi. Reset dalej niż
  // horyzont i tak nie daje sygnału: granic okien do niego się nie liczy
  // (odległy reset to długie obliczenia blokujące demona).
  const beyond = m.reset - now > p.horizonMs;
  const active = beyond
    ? (a: number, b: number) => b - a
    : spanOf(p, Math.min(since, now), m.reset);
  const projected = Math.min(
    100,
    used + perDay * active(since, m.reset) / DAY,
  );
  const reserve = 100 - p.buffer - projected;
  const paused: Pick<Forecast, "usefulMs" | "pauseStart"> =
    p.pauses?.length && !beyond
      ? { usefulMs: active(now, m.reset), ...pauseStartOf(p, now, m.reset) }
      : {};
  // Reset poza horyzontem przy oknach ciszy: prognoza bez granic okien
  // liczyłaby ciszę jako pracę – w raporcie bez prognozy i rezerwy.
  const shown = !beyond || !p.pauses?.length;
  const numbers = {
    ...withReset,
    ...quality,
    used,
    ratePerDay: round1(perDay),
    ...(shown
      ? {
        projected: round1(projected),
        reserve: round1(reserve),
        reserveRaw: reserve,
      }
      : {}),
    ...paused,
  };
  if (beyond) {
    return {
      ok: false,
      reason: `reset za ${round1((m.reset - now) / HOUR)} h (horyzont ${
        round1(p.horizonMs / HOUR)
      } h)`,
      ...numbers,
    };
  }
  if (
    paused.usefulMs !== undefined && paused.usefulMs < p.minUsefulMs
  ) {
    return {
      ok: false,
      reason: `za mało czasu poza ciszą do resetu (${
        round1(paused.usefulMs / HOUR)
      } h; potrzeba ${round1(p.minUsefulMs / HOUR)} h)`,
      ...numbers,
    };
  }
  if (reserve < p.threshold) {
    return {
      ok: false,
      reason:
        `brak nadwyżki (rezerwa ${numbers.reserve} pp < próg ${p.threshold})`,
      ...numbers,
    };
  }
  return { ok: true, ...numbers };
}

/** Początek pierwszej ciszy po `now` i przed resetem (twardy stop pracy). */
function pauseStartOf(
  p: Params,
  now: number,
  reset: number,
): { pauseStart?: number } {
  const next = pauseIntervals(p.pauses, now, reset).find((x) => x.start > now);
  return next ? { pauseStart: next.start } : {};
}

/**
 * Okno-ograniczenie: musi mieć zapas ponad bufor. Wymaga wiarygodnego,
 * przyszłego terminu resetu i kilku kolejnych próbek z tym samym resetem bez
 * przerwy – pojedynczy świeży odczyt nie zatwierdza sygnału. Wyczerpane tylko
 * wtedy, gdy zużycie sięga bufora; mniej zapasu niż próg to brak nadwyżki.
 */
export function limit(
  seg: Segment | undefined,
  measure: MeasureResult,
  now: number,
  p: Params,
): Forecast {
  return withState(limitRaw(seg, measure, now, p), measure.ok, p);
}

function limitRaw(
  seg: Segment | undefined,
  measure: MeasureResult,
  now: number,
  p: Params,
): Raw {
  if (!measure.ok) return { ok: false, reason: measure.reason };
  const m = measure.measure;
  const conflict = clash(seg, m, p);
  if (conflict) return { ok: false, unknown: true, reason: conflict };
  const same = seg && m.reset !== null &&
      Math.abs(seg.reset - m.reset) <= RESET_TOLERANCE_MS
    ? seg.samples
    : [];
  // Starszy odczyt (np. spóźniona odpowiedź źródła) nie poprawia wyniku:
  // zużycie nie spada poniżej próbek tego odcinka z tego samego albo
  // późniejszego czasu pomiaru.
  const used = Math.max(
    m.used,
    ...same.filter(([at]) => at >= m.at).map(([, u]) => u),
  );
  // Próg porównujemy z wartością surową; zaokrąglenie tylko do prezentacji.
  const available = 100 - p.buffer - used;
  const base = { used, reserve: round1(available), reserveRaw: available };
  if (m.reset === null) {
    return { ok: false, unknown: true, reason: "brak terminu resetu", ...base };
  }
  if (m.reset <= now) {
    return {
      ok: false,
      unknown: true,
      reason: "termin resetu minął, czekam na nowy odczyt",
      ...base,
    };
  }
  const withReset = { ...base, reset: m.reset };
  if (used >= 100 - p.buffer) {
    return {
      ok: false,
      reason: `ograniczenie wyczerpane (${
        percent(used)
      } zużyte, bufor ${p.buffer} pp)`,
      ...withReset,
    };
  }
  const recent = same.slice(-p.limitSamples);
  const steady = recent.length >= p.limitSamples &&
    recent.every((x, i) => i === 0 || x[0] - recent[i - 1][0] <= p.gapMs) &&
    now - recent[recent.length - 1][0] <= p.gapMs;
  if (!steady) {
    return {
      ok: false,
      reason: `za mało kolejnych próbek z tym terminem resetu (${
        Math.min(same.length, p.limitSamples)
      } z ${p.limitSamples})`,
      ...withReset,
    };
  }
  if (available < p.threshold) {
    return {
      ok: false,
      reason:
        `za mało zapasu w ograniczeniu (${base.reserve} pp ponad bufor < próg ${p.threshold})`,
      ...withReset,
    };
  }
  return { ok: true, ...withReset };
}
