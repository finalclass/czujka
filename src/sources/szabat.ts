/** Wybudzenie o piątkowym lub sobotnim zachodzie słońca. */
import { formatLocal, localParts, shiftDate } from "../czas.ts";
import { localSunset } from "../okna_ciszy.ts";
import {
  ConfigError,
  type EventCalendar,
  type Item,
  type PollResult,
  type Source,
} from "../types.ts";
import { onlyKeys } from "../validate.ts";

const MINUTE = 60_000;
const GRACE = 15 * MINUTE;

export class SabbathSource implements Source {
  readonly calendar: EventCalendar;
  readonly description: string;
  readonly separate = true;

  constructor(
    raw: Record<string, unknown>,
    zone: string | undefined,
    private readonly now = Date.now,
  ) {
    const where = "zrodlo szabat";
    onlyKeys(raw, ["moment", "szerokosc", "dlugosc", "przesuniecie"], where);
    if (!zone) throw new ConfigError(`${where}: wymagana strefa czujki`);
    const { moment, szerokosc, dlugosc, przesuniecie = 0 } = raw;
    if (moment !== "poczatek" && moment !== "koniec") {
      throw new ConfigError(`${where}: moment = "poczatek" albo "koniec"`);
    }
    if (
      typeof szerokosc !== "number" || !Number.isFinite(szerokosc) ||
      Math.abs(szerokosc) > 90 || typeof dlugosc !== "number" ||
      !Number.isFinite(dlugosc) || Math.abs(dlugosc) > 180
    ) {
      throw new ConfigError(
        `${where}: szerokosc (od -90 do 90) i dlugosc (od -180 do 180) w stopniach`,
      );
    }
    if (
      typeof przesuniecie !== "number" || !Number.isInteger(przesuniecie) ||
      Math.abs(przesuniecie) > 720
    ) {
      throw new ConfigError(
        `${where}: przesuniecie w pełnych minutach od -720 do 720`,
      );
    }
    const place = { latitude: szerokosc, longitude: dlugosc };
    const start = moment === "poczatek";
    const day = start ? 5 : 6;
    const label = start ? "początek szabatu" : "koniec szabatu";
    const offset = przesuniecie * MINUTE;
    const minutes = `${offset > 0 ? "+" : ""}${przesuniecie} min`;
    const plan = `szabat ${JSON.stringify([zone, place, moment, offset])}`;
    this.description = `szabat: ${label}, zachód w ${
      start ? "piątek" : "sobotę"
    } ${minutes} (${zone})`;

    // Podobnie jak dla okien ciszy odrzucamy miejsca bez zachodu w bieżącym
    // lub następnym roku. Tu potrzebny jest tylko wybrany dzień tygodnia.
    const year = localParts(now(), zone).year;
    const first = localParts(Date.UTC(year, 0, 1), "UTC");
    for (let d = (day - first.weekday + 7) % 7; d < 731; d += 7) {
      try {
        localSunset(shiftDate(first, d), place, zone);
      } catch {
        throw new ConfigError(
          `${where}: w tym miejscu słońce nie zawsze zachodzi`,
        );
      }
    }

    this.calendar = {
      plan,
      zone,
      next(from) {
        // Cofnij przesunięcie przed wyborem daty. Wybudzenie może przypaść
        // w innej dobie, a między kolejnymi zachodami może zmienić się czas.
        const local = localParts(from - offset, zone);
        const date = shiftDate(local, (day - local.weekday + 7) % 7);
        let sunset = localSunset(date, place, zone);
        if (sunset + offset < from) {
          sunset = localSunset(shiftDate(date, 7), place, zone);
        }
        const at = sunset + offset;
        const expires = offset < 0 ? Math.min(at + GRACE, sunset) : at + GRACE;
        const item = {
          ref: `${label} ${new Date(at).toISOString().slice(0, 19)}Z`,
          fields: {
            zachod: formatLocal(sunset, zone),
            przesuniecie: minutes,
            termin: formatLocal(at, zone),
            wazny_do: formatLocal(expires, zone),
          },
          text: "",
          expires,
          check: plan,
        };
        return { at, expires, item };
      },
    };
  }

  poll(cursor: unknown): Promise<PollResult> {
    const now = this.now();
    // Po długim postoju interesuje nas najwyżej jeden wciąż ważny termin.
    const from = typeof cursor === "number" ? cursor : now;
    const event = this.calendar.next(Math.max(from, now - GRACE + 1));
    return Promise.resolve({
      cursor: Math.max(from, now + 1),
      items: event.at <= now && now < event.expires ? [event.item] : [],
      more: false,
      notes: [],
      origin: { kind: this.description, parts: [] },
    });
  }

  revalidate(check: string): Promise<string | null> {
    return Promise.resolve(
      check === this.calendar.plan ? null : "zmieniono plan szabatu",
    );
  }

  recent(count: number): Promise<Item[]> {
    const items: Item[] = [];
    let from = this.now();
    for (let n = 0; n < count; n++) {
      const event = this.calendar.next(from);
      items.push(event.item);
      from = event.at + 1;
    }
    return Promise.resolve(items);
  }

  endpoints(): Promise<string[]> {
    return Promise.resolve([]);
  }
}
