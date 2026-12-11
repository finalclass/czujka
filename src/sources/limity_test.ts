import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { parse } from "@std/toml";
import { ConfigError, type Item } from "../types.ts";
import { parseLimitsConfig } from "../limity/konfig.ts";
import {
  collectUsage,
  parseCacheFile,
  parseUsageSnapshot,
} from "../limity/kolektory.ts";
import { addSample, type WindowHistory } from "../limity/historia.ts";
import { combine, forecast } from "../limity/prognoza.ts";
import { LimitsSource } from "./limity.ts";
import { buildSource } from "./source.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-05T00:00:00Z");
const RESET = T0 + 60 * HOUR;

/** Zmyślona konfiguracja: dwie maszyny, wspólne konto, krótkie i długie okno. */
const CONFIG = `
typ = "limity"
historia = "24h"
min_probek = 12
luka = "1h"
horyzont = "48h"
bufor = 10
prog = 15
odstep = "6h"
waznosc = "2h"
swiezosc = "20m"

[[kolektor]]
nazwa = "host-a"
typ = "cache"
katalog = "/atrapa/cache"

[[kolektor]]
nazwa = "uslugi"
typ = "usage"
adres = "https://usage.example.test/v1/usage"
login = "przyklad.usage.login"
haslo = "przyklad.usage.haslo"

[[pula]]
nazwa = "alfa"
modele = "Model Alfa (wszystkie warianty)"
hosty = ["host-a", "host-b"]
prace = ["weryfikacja", "testy"]
[[pula.okno]]
nazwa = "tydzien"
pomiary = ["host-a:dostawca-alfa/weekly", "uslugi:alfa/weekly"]

[[pula]]
nazwa = "beta"
modele = "Model Beta"
hosty = ["host-a"]
prace = ["implementacja", "testy"]
[[pula.okno]]
nazwa = "tydzien"
pomiary = ["host-a:dostawca-beta/weekly"]
[[pula.okno]]
nazwa = "piec-godzin"
rola = "ograniczenie"
pomiary = ["host-a:dostawca-beta/5h"]

[[pula]]
nazwa = "gamma"
modele = "Model Gamma"
hosty = ["host-a"]
[[pula.okno]]
nazwa = "tydzien"
pomiary = ["host-a:dostawca-gamma/weekly"]

[[pula]]
nazwa = "saldo"
rodzaj = "przedplata"
modele = "Kredyty API"
hosty = ["host-a"]
`;

const config = () =>
  parseLimitsConfig(parse(CONFIG) as Record<string, unknown>);

interface World {
  now: number;
  /** Zużycie okien w pliku cache: dostawca → okno → [%, reset]. */
  cache: Record<string, Record<string, [number, number | null]>>;
  cacheAt: () => number;
  usage: Record<string, Record<string, [number, number | null]>>;
  usageAt: () => number;
  usageDown: boolean;
  usageStale: boolean;
}

function world(): World {
  const w: World = {
    now: T0,
    cache: {},
    cacheAt: () => w.now,
    usage: {},
    usageAt: () => w.now,
    usageDown: false,
    usageStale: false,
  };
  return w;
}

function source(w: World, dataDir?: string) {
  return new LimitsSource(config(), {
    secret: (key) => Promise.resolve(`wartosc-${key}`),
    now: () => w.now,
    dataDir,
    watchId: "bot/limity",
    fetch: (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      assertEquals(auth?.startsWith("Basic "), true);
      if (w.usageDown) {
        return Promise.reject(new TypeError("connection refused"));
      }
      return Promise.resolve(Response.json({
        version: 1,
        meters: Object.entries(w.usage).map(([id, windows]) => ({
          id,
          updatedAt: new Date(w.usageAt()).toISOString(),
          stale: w.usageStale,
          error: w.usageStale ? "credentials_missing" : null,
          windows: Object.entries(windows).map(([label, [used, reset]]) => ({
            label,
            usedPercent: used,
            resetsAt: reset === null ? null : new Date(reset).toISOString(),
          })),
        })),
      }));
    },
    cache: {
      readDir: async function* () {
        for (const name of Object.keys(w.cache)) {
          yield { name: `${name}.json`, isFile: true };
        }
        yield { name: "wylaczony.json", isFile: true };
      },
      readTextFile: (path) => {
        const name = path.slice(path.lastIndexOf("/") + 1, -5);
        if (name === "wylaczony") {
          return Promise.resolve(JSON.stringify({
            enabled: false,
            auth: { email: "nie-czytac@example.com" },
          }));
        }
        const windows = w.cache[name];
        return Promise.resolve(JSON.stringify({
          status: "ready",
          enabled: true,
          auth: { email: "nie-czytac@example.com", workspaceId: "x" },
          usageLimits: {
            checkedAt: new Date(w.cacheAt()).toISOString(),
            windows: Object.entries(windows).map(([id, [used, reset]]) => ({
              id,
              usedPercent: used,
              resetsAt: reset === null ? null : new Date(reset).toISOString(),
            })),
          },
        }));
      },
    },
  });
}

/** Przebiegi co `stepH` godzin; zużycie rośnie liniowo wg `used(h)`. */
async function run(
  w: World,
  src: LimitsSource,
  hours: number,
  set: (h: number) => void,
  cursor: unknown = null,
  stepH = 0.5,
): Promise<
  { items: Item[][]; cursor: unknown; expires: (number | undefined)[] }
> {
  const items: Item[][] = [];
  const expires: (number | undefined)[] = [];
  const start = w.now;
  for (let h = 0; h <= hours + 1e-9; h += stepH) {
    w.now = start + h * HOUR;
    set(h);
    const r = await src.poll(cursor);
    cursor = r.cursor;
    items.push(r.items);
    expires.push(r.expires);
  }
  return { items, cursor, expires };
}

const linear = (w: World, h: number, base = 20) => {
  w.cache["dostawca-alfa"] = { weekly: [base + 0.5 * h, RESET] };
  w.usage.alfa = { weekly: [base + 0.5 * h, RESET] };
};

Deno.test("limity konfig: przykład poprawny, pomiar liczony tylko raz", () => {
  const c = config();
  assertEquals(c.pools.map((p) => p.name), ["alfa", "beta", "gamma", "saldo"]);
  assertEquals(c.pools[1].work, ["implementacja", "testy"]);
  // Ten sam typ pracy w wielu pulach jest dozwolony.
  assert(
    c.pools[0].work.includes("testy") && c.pools[1].work.includes("testy"),
  );
  const doubled = CONFIG.replace(
    `pomiary = ["host-a:dostawca-gamma/weekly"]`,
    `pomiary = ["host-a:dostawca-alfa/weekly"]`,
  );
  assertThrows(
    () => parseLimitsConfig(parse(doubled) as Record<string, unknown>),
    ConfigError,
    "jedna pula liczona raz",
  );
  assertThrows(
    () =>
      parseLimitsConfig(
        parse(
          CONFIG.replace('adres = "https://', 'adres = "http://'),
        ) as Record<
          string,
          unknown
        >,
      ),
    ConfigError,
    "https",
  );
  assertThrows(
    () =>
      parseLimitsConfig(
        parse(
          CONFIG.replace(
            'prace = ["weryfikacja", "testy"]',
            'prace = ["a", "a"]',
          ),
        ) as Record<string, unknown>,
      ),
    ConfigError,
    "powtórzony typ pracy",
  );
  const built = buildSource(parse(CONFIG), {
    secret: () => Promise.reject(new Error("x")),
  });
  assertEquals(built.secretKeys, [
    "przyklad.usage.login",
    "przyklad.usage.haslo",
  ]);
});

Deno.test("limity kolektory: cache bez tożsamości konta, migawka usługi", () => {
  const parsed = parseCacheFile(
    "k",
    "dost",
    JSON.stringify({
      status: "ready",
      auth: { email: "tajny@example.com" },
      usageLimits: {
        checkedAt: "2026-01-05T00:00:00Z",
        windows: [{ id: "weekly", usedPercent: 12, resetsAt: null }],
      },
    }),
  );
  assertEquals(parsed.readings.length, 1);
  assertEquals(parsed.readings[0].resetsAt, null);
  assert(!JSON.stringify(parsed).includes("tajny"));
  assertEquals(
    parseCacheFile(
      "k",
      "x",
      JSON.stringify({
        status: "ready",
        usageLimits: { unavailable: { reason: "probeFailed" } },
      }),
    ).line,
    "x: ready, limity niedostępne (probeFailed)",
  );
  assertEquals(
    parseCacheFile("k", "x", JSON.stringify({ status: "ready" })).line,
    "x: ready, brak danych o limitach",
  );
  const snap = parseUsageSnapshot("u", {
    version: 1,
    meters: [
      {
        id: "alfa",
        updatedAt: "2026-01-05T00:00:00Z",
        stale: true,
        error: "source_offline",
        windows: [{ label: "weekly", usedPercent: 30, resetsAt: null }],
      },
      { id: "kredyty", windows: [], balance: { amount: 3, currency: "USD" } },
    ],
  });
  assertEquals(snap.readings[0].stale, true);
  assertEquals(snap.discovered, [
    "alfa: okna: weekly, nieaktualne, błąd source_offline",
    "kredyty: saldo (środki przedpłacone)",
  ]);
  assertThrows(() => parseUsageSnapshot("u", { version: 2, meters: [] }));
});

Deno.test("limity kolektory: usługa niedostępna i błąd HTTP bez sekretów", async () => {
  const c = config().collectors[1];
  if (c.type !== "usage") throw new Error("zły kolektor");
  const down = await collectUsage(c, {
    secret: () => Promise.resolve("sekret-123"),
    fetch: () => Promise.resolve(new Response("sekret-123", { status: 401 })),
  });
  assertEquals(down.error, "HTTP 401");
  assertEquals(down.readings, []);
});

Deno.test("limity prognoza: sprzeczne, nieświeże i bez resetu nie dają sygnału", () => {
  const p = config().params;
  const r = (used: number, reset: number | null, at = T0, stale = false) => ({
    ref: "k:a/b",
    usedPercent: used,
    resetsAt: reset,
    measuredAt: at,
    stale,
  });
  assertEquals(combine([], T0, p).ok, false);
  const conflict = combine([r(20, RESET), r(30, RESET)], T0, p);
  assert(!conflict.ok && conflict.reason.includes("sprzeczne"));
  const resets = combine([r(20, RESET), r(20, RESET + 2 * HOUR)], T0, p);
  assert(!resets.ok && resets.reason.includes("terminy resetu"));
  const old = combine([r(20, RESET, T0 - HOUR)], T0, p);
  assert(!old.ok && old.reason.includes("nieświeże"));
  const stale = combine([r(20, RESET, T0, true)], T0, p);
  assert(!stale.ok);
  const ok = combine([r(20, RESET), r(21, RESET, T0 - HOUR)], T0, p);
  assert(ok.ok && ok.measure.used === 20, "nieświeży odczyt pominięty");
  const noReset = forecast(undefined, [], combine([r(20, null)], T0, p), T0, p);
  assertEquals(noReset.reason, "brak terminu resetu");
  assertEquals(noReset.state, "brak");
  assertEquals(forecast(undefined, [], conflict, T0, p).state, "nieznany");
  assertEquals(
    forecast(undefined, [], combine([r(95, RESET)], T0, p), T0, p).state,
    "wyczerpane",
  );
  const cold = forecast(undefined, [], combine([r(20, RESET)], T0, p), T0, p);
  assertStringIncludes(cold.reason!, "zimny start");
});

Deno.test("limity historia: reset i spadek zamykają odcinek, nie nadpisują historii", () => {
  const w: WindowHistory = { closed: [] };
  addSample(w, T0, 10, RESET);
  addSample(w, T0 + HOUR, 12, RESET);
  addSample(w, T0 + 2 * HOUR, 5, RESET); // spadek bez resetu
  assertEquals(w.closed.map((c) => c.why), ["spadek"]);
  addSample(w, T0 + 3 * HOUR, 1, RESET + 168 * HOUR); // nowy reset
  assertEquals(w.closed.map((c) => c.why), ["spadek", "reset"]);
  assertEquals(w.current?.samples, [[T0 + 3 * HOUR, 1]]);
  assertEquals(addSample(w, T0 + 3 * HOUR, 1, RESET + 168 * HOUR), false);
});

Deno.test("limity: zimny start nie budzi; po dobie online sygnał z rezerwą, budżetem i pracami", async () => {
  const w = world();
  const src = source(w);
  const { items, expires } = await run(w, src, 26, (h) => linear(w, h));
  const first = items.findIndex((list) => list.length > 0);
  assert(
    first >= 48,
    `sygnał dopiero po dobie historii (był w przebiegu ${first})`,
  );
  const alfa = items[first].find((i) => i.ref === "pula alfa")!;
  assertEquals(alfa.fields.prace, "weryfikacja | testy (tylko te typy pracy)");
  assertEquals(alfa.fields.hosty, "host-a, host-b");
  assertStringIncludes(alfa.fields["okno tydzien"], "rezerwa");
  assertStringIncludes(alfa.fields.budzet, "pp okna tydzien");
  assertEquals(
    alfa.fields.wazny_do,
    new Date(w.now - (items.length - 1 - first) * HOUR / 2 + 2 * HOUR)
      .toISOString().slice(0, 16) + "Z",
  );
  assertEquals(expires[first], T0 + first * HOUR / 2 + 2 * HOUR);
  // Deduplikacja: w odstępie 6 h ten sam odcinek nie budzi drugi raz.
  const repeats = items.slice(first + 1).filter((l) =>
    l.some((i) => i.ref === "pula alfa")
  );
  assertEquals(repeats.length, 0);
  // Pula bez przypisanych prac i środki przedpłacone nigdy nie dają sygnału.
  assert(items.flat().every((i) => i.ref === "pula alfa"));
  const report = (await src.report()).join("\n");
  assertStringIncludes(report, "kolektor host-a (cache): zdrowy");
  assertStringIncludes(report, "wylaczony: wyłączony");
  assertStringIncludes(report, "alfa (subskrypcja; host-a, host-b): NADWYŻKA");
  assertStringIncludes(
    report,
    "saldo (przedplata; host-a): BEZ SYGNAŁÓW – środki przedpłacone",
  );
  assert(!report.includes("nie-czytac"));
});

Deno.test("limity: szybkie zużycie nie daje sygnału (brak nadwyżki)", async () => {
  const w = world();
  const src = source(w);
  const { items } = await run(w, src, 26, (h) => {
    w.cache["dostawca-alfa"] = { weekly: [20 + 1.5 * h, RESET] };
    w.usage.alfa = { weekly: [20 + 1.5 * h, RESET] };
  });
  assertEquals(items.flat(), []);
  assertStringIncludes(
    (await src.report()).join("\n"),
    "alfa (subskrypcja; host-a, host-b): BRAK NADWYŻKI – tydzien: brak nadwyżki",
  );
});

Deno.test("limity: offline i nieświeże dane nie budzą; status pokazuje problem", async () => {
  const w = world();
  const src = source(w);
  // Doba historii, potem obie maszyny milkną: cache zamarza, usługa nie odpowiada.
  let frozen = 0;
  w.cacheAt = () => frozen || w.now;
  const { items } = await run(w, src, 26, (h) => {
    linear(w, h);
    if (h >= 23.5) {
      frozen ||= w.now;
      w.usageDown = true;
    }
  });
  assertEquals(items.flat(), []);
  const report = (await src.report()).join("\n");
  assertStringIncludes(report, "kolektor uslugi (usage): PROBLEM");
  assertStringIncludes(report, "LIMIT NIEZNANY – tydzien: dane nieświeże");
});

Deno.test("limity: wspólne konto na dwóch maszynach – jedna pula, sprzeczne pomiary blokują", async () => {
  const w = world();
  const src = source(w);
  const { items } = await run(w, src, 26, (h) => {
    linear(w, h);
    // Druga maszyna (usługa) widzi to samo konto inaczej: sprzeczność.
    if (h >= 20) w.usage.alfa = { weekly: [60, RESET] };
  });
  assertEquals(items.flat(), []);
  assertStringIncludes(
    (await src.report()).join("\n"),
    "LIMIT NIEZNANY – tydzien: sprzeczne pomiary",
  );
  // Gdy jedna maszyna jest offline, druga wystarcza (to ta sama pula).
  const w2 = world();
  const src2 = source(w2);
  const r2 = await run(w2, src2, 26, (h) => {
    linear(w2, h);
    w2.usageDown = h >= 20;
  });
  assert(r2.items.flat().some((i) => i.ref === "pula alfa"));
  assertEquals(r2.items.flat().filter((i) => i.ref === "pula alfa").length, 1);
});

Deno.test("limity: przecięcie krótkiego i długiego okna", async () => {
  const w = world();
  const src = source(w);
  let short = 95;
  const set = (h: number) => {
    linear(w, h);
    w.cache["dostawca-beta"] = {
      weekly: [10 + 0.4 * h, RESET],
      "5h": [short, w.now + 3 * HOUR],
    };
  };
  const first = await run(w, src, 26, set);
  assert(
    first.items.flat().every((i) => i.ref !== "pula beta"),
    "krótkie okno wyczerpane",
  );
  assertStringIncludes(
    (await src.report()).join("\n"),
    "beta (subskrypcja; host-a): WYCZERPANE – piec-godzin: ograniczenie wyczerpane",
  );
  short = 30;
  w.now += HOUR / 2;
  set(26.5);
  const next = await src.poll(first.cursor);
  const beta = next.items.find((i) => i.ref === "pula beta")!;
  assertStringIncludes(
    beta.fields["ograniczenie piec-godzin"],
    "najwyżej 60 pp",
  );
  assertStringIncludes(beta.fields.budzet, "nie przekraczaj też ograniczeń");
  assertEquals(
    beta.fields.prace,
    "implementacja | testy (tylko te typy pracy)",
  );
  // Ważność nie dłuższa niż najbliższy reset (krótkiego okna, ale ono jest
  // tylko ograniczeniem – i tak min z resetów okien puli).
  assertEquals(next.expires, Math.min(w.now + 2 * HOUR, w.now + 3 * HOUR));
});

Deno.test("limity: restart demona – historia i deduplikacja przetrwają", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const a = source(w, dir);
  const before = await run(w, a, 26, (h) => linear(w, h));
  assertEquals(
    before.items.flat().filter((i) => i.ref === "pula alfa").length,
    1,
  );
  // Nowa instancja (nowy proces) z tym samym katalogiem danych i kursorem.
  const b = source(w, dir);
  w.now += HOUR / 2;
  linear(w, 26.5);
  const again = await b.poll(before.cursor);
  assertEquals(
    again.items,
    [],
    "ta sama nadwyżka nie budzi ponownie po restarcie",
  );
  assertStringIncludes((await b.report()).join("\n"), "NADWYŻKA");
  // Po odstępie sygnał wraca; po zmianie resetu historia zaczyna nowy odcinek.
  w.now += 6 * HOUR;
  linear(w, 33);
  const later = await b.poll(again.cursor);
  assertEquals(later.items.map((i) => i.ref), ["pula alfa"]);
  w.now += HOUR / 2;
  w.cache["dostawca-alfa"] = { weekly: [1, RESET + 168 * HOUR] };
  w.usage.alfa = { weekly: [1, RESET + 168 * HOUR] };
  const reset = await b.poll(later.cursor);
  assertEquals(reset.items, [], "po resecie zimny start");
  assertStringIncludes((await b.report()).join("\n"), "za krótka historia");
});

Deno.test("limity: próba na sucho nie zapisuje historii", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  linear(w, 0);
  const dry = await source(w, dir).dryRun();
  assertEquals(dry.items, []);
  assert(dry.lines.some((l) => l.includes("za krótka historia")));
  assertEquals([...Deno.readDirSync(dir)].length, 0);
});

Deno.test("limity: pula z błędem źródła ma limit NIEZNANY, nie wyczerpany i bez sugestii", async () => {
  const w = world();
  const src = source(w);
  const { items } = await run(w, src, 26, (h) => {
    linear(w, h);
    // Źródło pchające przestało się logować: stare dane z flagą i błędem.
    w.usageStale = true;
    w.cacheAt = () => T0;
  });
  assertEquals(items.flat(), []);
  const report = (await src.report()).join("\n");
  assertStringIncludes(
    report,
    "alfa (subskrypcja; host-a, host-b): LIMIT NIEZNANY",
  );
  assertStringIncludes(report, "błąd źródła credentials_missing");
  assert(!report.includes("alfa (subskrypcja; host-a, host-b): WYCZERPANE"));
  // Także pomiar, którego nikt nie dostarcza, to „nieznany”, nie „wyczerpany”.
  assertStringIncludes(
    report,
    "gamma (subskrypcja; host-a): LIMIT NIEZNANY – tydzien: brak odczytu",
  );
});
