import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { parse } from "@std/toml";
import { ConfigError, type Item } from "../types.ts";
import {
  type LimitsConfig,
  parseLimitsConfig,
  requestKey,
} from "../limity/konfig.ts";
import {
  accountTag,
  collectCache,
  collectUsage,
  MAX_BYTES,
  MAX_FILES,
  MAX_METERS,
  MAX_WINDOWS,
  parseCacheFile,
  parseUsageSnapshot,
  readBounded,
  type Reading,
} from "../limity/kolektory.ts";
import {
  addSample,
  type History,
  type Sample,
  type WindowHistory,
  writeAll,
} from "../limity/historia.ts";
import {
  combine,
  forecast,
  limit,
  measureWindow,
  percent,
  vet,
} from "../limity/prognoza.ts";
import { LimitsSource, opportunities } from "./limity.ts";
import { buildSource } from "./source.ts";
import { formatMessage } from "../message.ts";
import { formatLocal } from "../czas.ts";
import type { PauseWindow } from "../okna_ciszy.ts";

const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = Date.parse("2026-01-05T00:00:00Z");
const RESET = T0 + 60 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + "Z";

const PARAMS = `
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
ciaglosc = "2h"
`;

/**
 * Zmyślona konfiguracja: dwie maszyny, wspólne konto, krótkie i długie okno.
 * Każde fizyczne okno opisane raz; pule tylko się do nich odwołują.
 */
const CONFIG = `${PARAMS}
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

[[okno]]
nazwa = "alfa-tydzien"
pomiary = ["host-a:dostawca-alfa/weekly", "uslugi:alfa/weekly"]

[[okno]]
nazwa = "beta-tydzien"
pomiary = ["host-a:dostawca-beta/weekly"]

[[okno]]
nazwa = "beta-5h"
pomiary = ["host-a:dostawca-beta/5h"]

[[okno]]
nazwa = "gamma-tydzien"
pomiary = ["host-a:dostawca-gamma/weekly"]

[[pula]]
nazwa = "alfa"
modele = "Model Alfa (wszystkie warianty)"
hosty = ["host-a", "host-b"]
prace = ["weryfikacja", "testy"]
budzet = "alfa-tydzien"

[[pula]]
nazwa = "beta"
modele = "Model Beta"
hosty = ["host-a"]
prace = ["implementacja", "testy"]
budzet = "beta-tydzien"
ograniczenia = ["beta-5h"]

[[pula]]
nazwa = "gamma"
modele = "Model Gamma"
hosty = ["host-a"]
budzet = "gamma-tydzien"

[[pula]]
nazwa = "saldo"
rodzaj = "przedplata"
modele = "Kredyty API"
hosty = ["host-a"]
`;

const config = (text = CONFIG): LimitsConfig =>
  parseLimitsConfig(parse(text) as Record<string, unknown>);

const rejects = (text: string, message: string) =>
  assertThrows(() => config(text), ConfigError, message);

interface World {
  now: number;
  /** Zużycie okien w pliku cache: dostawca → okno → [%, reset]. */
  cache: Record<string, Record<string, [number, number | null]>>;
  cacheAt: () => number;
  usage: Record<string, Record<string, [number, number | null]>>;
  usageAt: () => number;
  usageDown: boolean;
  usageStale: boolean;
  /** Własna odpowiedź usługi (zamiast migawki z `usage`). */
  respond?: () => Response;
  /** Ostatni nagłówek Authorization wysłany do usługi. */
  auth?: string | null;
  /** Surowa treść pliku cache dostawcy (zamiast wygenerowanej). */
  raw?: Record<string, string>;
  /** Pola tożsamości konta w pliku cache dostawcy (domyślnie stałe). */
  account?: Record<string, { auth?: object; fingerprint?: string }>;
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

const windowsOf = (
  windows: Record<string, [number, number | null]>,
  key: "id" | "label",
) =>
  Object.entries(windows).map(([name, [used, reset]]) => ({
    [key]: name,
    usedPercent: used,
    resetsAt: reset === null ? null : new Date(reset).toISOString(),
  }));

interface SourceOptions {
  dataDir?: string;
  config?: string;
  pauses?: PauseWindow[];
  realPath?: (path: string) => Promise<string>;
  readLoginFile?: (path: string) => Promise<string>;
}

function source(w: World, o: SourceOptions = {}) {
  const c = config(o.config);
  if (o.pauses) c.params.pauses = o.pauses;
  return new LimitsSource(c, {
    secret: (key) => Promise.resolve(`wartosc-${key}`),
    now: () => w.now,
    dataDir: o.dataDir,
    watchId: "bot/limity",
    realPath: o.realPath ?? ((path) => Promise.resolve(path)),
    readLoginFile: o.readLoginFile,
    fetch: (_input, init) => {
      w.auth = new Headers(init?.headers).get("authorization");
      assertEquals(w.auth?.startsWith("Basic "), true);
      if (w.usageDown) {
        return Promise.reject(new TypeError("connection refused"));
      }
      if (w.respond) return Promise.resolve(w.respond());
      return Promise.resolve(Response.json({
        version: 1,
        meters: Object.entries(w.usage).map(([id, windows]) => ({
          id,
          updatedAt: new Date(w.usageAt()).toISOString(),
          stale: w.usageStale,
          error: w.usageStale ? "credentials_missing" : null,
          windows: windowsOf(windows, "label"),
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
        if (w.raw?.[name] !== undefined) return Promise.resolve(w.raw[name]);
        const account = w.account?.[name];
        return Promise.resolve(JSON.stringify({
          status: "ready",
          enabled: true,
          auth: account?.auth ??
            { email: "nie-czytac@example.com", workspaceId: "x" },
          usageLimits: {
            checkedAt: new Date(w.cacheAt()).toISOString(),
            windows: windowsOf(w.cache[name] ?? {}, "id"),
            ...(account?.fingerprint
              ? { credentialFingerprint: account.fingerprint }
              : {}),
          },
        }));
      },
    },
  });
}

/** Przebiegi od godziny `from` do `to` (od T0) co `stepH` godzin. */
async function run(
  w: World,
  src: LimitsSource,
  from: number,
  to: number,
  set: (h: number) => void,
  cursor: unknown = null,
  stepH = 0.5,
): Promise<{ items: Item[][]; cursor: unknown }> {
  const items: Item[][] = [];
  for (let h = from; h <= to + 1e-9; h += stepH) {
    w.now = T0 + h * HOUR;
    set(h);
    const r = await src.poll(cursor);
    cursor = r.cursor;
    items.push(r.items);
  }
  return { items, cursor };
}

const linear = (w: World, h: number, base = 20) => {
  w.cache["dostawca-alfa"] = { weekly: [base + 0.5 * h, RESET] };
  w.usage.alfa = { weekly: [base + 0.5 * h, RESET] };
};

/** Nazwa okna z `ref` sygnału: `okno <nazwa> (…)`. */
const win = (i: Item) => i.ref.split(" ")[1];

const report = async (src: LimitsSource) => (await src.report()).join("\n");

async function savedHistory(dir: string): Promise<History> {
  const [file] = [...Deno.readDirSync(`${dir}/limity`)];
  return JSON.parse(await Deno.readTextFile(`${dir}/limity/${file.name}`));
}

// ---------------------------------------------------------------- konfiguracja

Deno.test("limity konfig: przykład poprawny, okna opisane raz, pule się odwołują", () => {
  const c = config();
  assertEquals(c.pools.map((p) => p.name), ["alfa", "beta", "gamma", "saldo"]);
  assertEquals(c.pools[1].work, ["implementacja", "testy"]);
  assertEquals(c.pools[1].budget, "beta-tydzien");
  assertEquals(c.pools[1].constraints, ["beta-5h"]);
  assertEquals(
    c.windows.map((w) => [w.name, w.role]),
    [
      ["alfa-tydzien", "budzet"],
      ["beta-tydzien", "budzet"],
      ["beta-5h", "ograniczenie"],
      ["gamma-tydzien", "budzet"],
    ],
  );
  // Ten sam typ pracy w wielu pulach jest dozwolony.
  assert(
    c.pools[0].work.includes("testy") && c.pools[1].work.includes("testy"),
  );
  rejects(
    CONFIG.replace(
      `pomiary = ["host-a:dostawca-gamma/weekly"]`,
      `pomiary = ["host-a:dostawca-alfa/weekly"]`,
    ),
    "jedno okno liczone raz",
  );
  rejects(CONFIG.replace('adres = "https://', 'adres = "http://'), "https");
  rejects(
    CONFIG.replace('prace = ["weryfikacja", "testy"]', 'prace = ["a", "a"]'),
    "powtórzony typ pracy",
  );
  // Stara składnia (okno w puli) – czytelny błąd z podpowiedzią.
  rejects(
    CONFIG.replace(
      'budzet = "alfa-tydzien"',
      '[[pula.okno]]\nnazwa = "x"\npomiary = ["host-a:x/weekly"]',
    ),
    "budzet i ograniczenia",
  );
  rejects(
    CONFIG.replace('ograniczenia = ["beta-5h"]', 'ograniczenia = ["nie-ma"]'),
    "nazwa okna z zrodlo.okno",
  );
  // To samo okno jako budżet jednej puli i ograniczenie innej.
  rejects(
    CONFIG.replace('budzet = "gamma-tydzien"', 'budzet = "beta-5h"'),
    "albo budżetem, albo ograniczeniem",
  );
  rejects(
    CONFIG.replace('budzet = "gamma-tydzien"', 'budzet = "alfa-tydzien"'),
    "gamma-tydzien: żadna pula go nie używa",
  );
  rejects(
    CONFIG.replace(
      'rodzaj = "przedplata"',
      'rodzaj = "przedplata"\nbudzet = "gamma-tydzien"',
    ),
    "bez budżetu",
  );
  rejects(CONFIG.replace('ciaglosc = "2h"', 'ciaglosc = "2"'), "ciaglosc");
  rejects(
    CONFIG.replace('ciaglosc = "2h"', "min_probek_ograniczenia = 1"),
    "min_probek_ograniczenia",
  );
  const built = buildSource(parse(CONFIG), {
    secret: () => Promise.reject(new Error("x")),
  });
  assertEquals(built.secretKeys, [
    "przyklad.usage.login",
    "przyklad.usage.haslo",
  ]);
});

Deno.test("limity konfig (L1-3): to samo źródło dwa razy wymaga jawnie innego konta", () => {
  // Ten sam katalog w dwóch kolektorach (także zapisany inaczej).
  rejects(
    CONFIG.replace(
      '[[kolektor]]\nnazwa = "uslugi"',
      '[[kolektor]]\nnazwa = "host-b"\ntyp = "cache"\nkatalog = "/atrapa//cache/"\n\n[[kolektor]]\nnazwa = "uslugi"',
    ),
    "to samo źródło co host-a",
  );
  const two = `${PARAMS}
[[kolektor]]
nazwa = "a"
typ = "cache"
katalog = "/atrapa/a"
[[kolektor]]
nazwa = "b"
typ = "cache"
katalog = "/atrapa/b"
[[okno]]
nazwa = "pierwsze"
pomiary = ["a:dost/weekly"]
KONTO_A
[[okno]]
nazwa = "drugie"
pomiary = ["b:dost/weekly"]
KONTO_B
[[pula]]
nazwa = "p1"
modele = "M"
hosty = ["a"]
budzet = "pierwsze"
[[pula]]
nazwa = "p2"
modele = "M"
hosty = ["b"]
budzet = "drugie"
`;
  const variant = (a: string, b: string) =>
    two.replace("KONTO_A", a).replace("KONTO_B", b);
  // Bez etykiet konta: to prawie na pewno jedno konto policzone dwa razy.
  rejects(variant("", ""), "różnymi etykietami konto");
  rejects(variant('konto = "k1"', ""), "różnymi etykietami konto");
  rejects(variant('konto = "k1"', 'konto = "k1"'), "różnymi etykietami konto");
  // Jawnie różne konta: dwa budżety są zamierzone.
  assertEquals(
    config(variant('konto = "k1"', 'konto = "k2"')).windows.length,
    2,
  );
  // Ten sam pomiar dwa razy w jednym oknie.
  rejects(
    variant('konto = "k1"', 'konto = "k2"').replace(
      '["a:dost/weekly"]',
      '["a:dost/weekly", "a:dost/weekly"]',
    ),
    "powtórzony pomiar",
  );
});

Deno.test("limity konfig (L1-3, runda 2): adres różniący się fragmentem albo końcowym ukośnikiem to to samo źródło", () => {
  const second = (adres: string) =>
    CONFIG.replace(
      '[[kolektor]]\nnazwa = "uslugi"',
      `[[kolektor]]\nnazwa = "uslugi-2"\ntyp = "usage"\nadres = "${adres}"\nlogin = "przyklad.usage.login"\nhaslo = "przyklad.usage.haslo"\n\n[[kolektor]]\nnazwa = "uslugi"`,
    );
  for (
    const adres of [
      "https://usage.example.test/v1/usage#drugi",
      "https://usage.example.test/v1/usage/",
      "https://USAGE.Example.TEST:443/v1/usage//#x",
    ]
  ) rejects(second(adres), "to samo źródło co uslugi-2");
  // Inna ścieżka albo inne zapytanie to inne źródło.
  config(second("https://usage.example.test/v2/usage"));
  config(second("https://usage.example.test/v1/usage?konto=2"));
  assertEquals(
    requestKey("https://Usage.Example.Test:443/v1/usage/#f"),
    "https://usage.example.test/v1/usage",
  );
  assertEquals(
    requestKey("https://h.example.test/#f"),
    "https://h.example.test/",
  );
});

Deno.test("limity konfig: plik logowania zamiast kluczy Floty", () => {
  const withFile = CONFIG.replace(
    'login = "przyklad.usage.login"\nhaslo = "przyklad.usage.haslo"',
    'plik_logowania = "/atrapa/logowanie.json"',
  );
  const c = config(withFile);
  const usage = c.collectors[1];
  assert(usage.type === "usage");
  assertEquals(usage.auth, { type: "plik", path: "/atrapa/logowanie.json" });
  const built = buildSource(parse(withFile), {
    secret: () => Promise.reject(new Error("x")),
  });
  assertEquals(built.secretKeys, []);
  const src = new LimitsSource(c, { secret: () => Promise.reject() });
  assertEquals(src.readPaths(), ["/atrapa/cache", "/atrapa/logowanie.json"]);
  rejects(
    CONFIG.replace(
      'login = "przyklad.usage.login"',
      'login = "przyklad.usage.login"\nplik_logowania = "/atrapa/l.json"',
    ),
    "plik_logowania albo login i haslo",
  );
  rejects(
    withFile.replace('"/atrapa/logowanie.json"', '"logowanie.json"'),
    "ścieżka bezwzględna",
  );
});

// ----------------------------------------------------------------- kolektory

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
    T0,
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
      T0,
    ).line,
    "x: gotowy, limity niedostępne (nieudane sprawdzenie limitów)",
  );
  assertEquals(
    parseCacheFile("k", "x", JSON.stringify({ status: "ready" }), T0).line,
    "x: gotowy, brak danych o limitach",
  );
  // Status i powód z pliku: tylko zamknięta lista znanych wartości.
  assertEquals(
    parseCacheFile(
      "k",
      "x",
      JSON.stringify({ status: "Bearer tajne-haslo-123" }),
      T0,
    ).line,
    "x: stan nieznany, brak danych o limitach",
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
  }, T0 + 30 * MIN);
  assertEquals(snap.readings[0].stale, true);
  assertEquals(snap.readings[0].measuredAt, T0);
  assertEquals(snap.discovered, [
    "alfa: okna: weekly, pomiar 30 min temu; źródło nie dosyła danych",
    "kredyty: saldo (środki przedpłacone), bez czasu pomiaru",
  ]);
  assertThrows(() => parseUsageSnapshot("u", { version: 2, meters: [] }, T0));
});

Deno.test("limity kolektory (L1-2): tekst błędu źródła nigdy nie przechodzi", () => {
  const secret = "Bearer tajne-haslo-123";
  const snap = parseUsageSnapshot("u", {
    version: 1,
    meters: [{
      id: "alfa",
      updatedAt: "2026-01-05T00:00:00Z",
      error: secret,
      windows: [{ label: "weekly", usedPercent: 30, resetsAt: null }],
    }, {
      id: "beta",
      updatedAt: "2026-01-05T00:00:00Z",
      error: "auth_expired",
      windows: [{ label: "weekly", usedPercent: 30, resetsAt: null }],
    }],
  }, T0);
  assert(!JSON.stringify(snap).includes("tajne"));
  assertEquals(snap.readings[0].problem, "błąd źródła (nieznany kod)");
  assertEquals(
    snap.readings[1].problem,
    "logowanie źródła do dostawcy wygasło",
  );
});

Deno.test("limity kolektory (L1-6): okno powtórzone w jednej migawce to sprzeczność", () => {
  const p = config().params;
  const file = (a: number, b: number) =>
    JSON.stringify({
      status: "ready",
      usageLimits: {
        checkedAt: new Date(T0).toISOString(),
        windows: [
          { id: "weekly", usedPercent: a, resetsAt: "2026-01-07T12:00:00Z" },
          { id: "weekly", usedPercent: b, resetsAt: "2026-01-07T12:00:00Z" },
        ],
      },
    });
  const conflict = parseCacheFile("k", "d", file(95, 10), T0).readings;
  assertEquals(conflict.length, 1);
  assertEquals(conflict[0].conflict, true);
  const measure = combine(conflict, T0, p);
  assert(!measure.ok);
  assertStringIncludes(measure.reason, "okno powtórzone w jednej migawce");
  assertEquals(forecast(undefined, [], measure, T0, p).state, "nieznany");
  // Identyczne powtórzenie to jeden zwykły odczyt.
  const same = parseCacheFile("k", "d", file(20, 20), T0).readings;
  assertEquals(same.length, 1);
  assert(!same[0].conflict && combine(same, T0, p).ok);
  // To samo w migawce usługi.
  const snap = parseUsageSnapshot("u", {
    version: 1,
    meters: [{
      id: "alfa",
      updatedAt: new Date(T0).toISOString(),
      windows: [
        { label: "weekly", usedPercent: 95, resetsAt: null },
        { label: "weekly", usedPercent: 10, resetsAt: null },
      ],
    }],
  }, T0);
  assertEquals(snap.readings.length, 1);
  assertEquals(snap.readings[0].conflict, true);
});

Deno.test("limity kolektory: usługa niedostępna i błędy HTTP/dekodowania bez sekretów", async () => {
  const c = config().collectors[1];
  if (c.type !== "usage") throw new Error("zły kolektor");
  const call = (respond: () => Promise<Response>, secretFails = false) =>
    collectUsage(c, T0, {
      secret: () =>
        secretFails
          ? Promise.reject(new Error("sekret-123"))
          : Promise.resolve("sekret-123"),
      fetch: respond,
    });
  const status = await call(() =>
    Promise.resolve(new Response("sekret-123", { status: 401 }))
  );
  assertEquals(status.error, "HTTP 401");
  assertEquals(status.readings, []);
  assertEquals(
    (await call(() => Promise.resolve(new Response("{sekret-123")))).error,
    "nieczytelna odpowiedź usługi",
  );
  assertEquals(
    (await call(() => Promise.resolve(Response.json({ version: 9 })))).error,
    "nieznany format migawki (oczekiwano version 1)",
  );
  assertEquals(
    (await call(() => Promise.reject(new TypeError("sekret-123 refused"))))
      .error,
    "brak połączenia z usługą",
  );
  assertEquals(
    (await call(() => Promise.reject(new Error("sekret-123")))).error,
    "błąd odczytu usługi",
  );
  assertEquals(
    (await call(() => Promise.resolve(Response.json({})), true)).error,
    "brak danych logowania w config.toml Floty",
  );
});

Deno.test("limity kolektory (L1-13): limity bajtów, plików i czasu", async () => {
  const c = config().collectors[1];
  if (c.type !== "usage") throw new Error("zły kolektor");
  const usage = (respond: typeof fetch, timeoutMs?: number) =>
    collectUsage(c, T0, {
      secret: () => Promise.resolve("x"),
      fetch: respond,
      timeoutMs,
    });
  // Odpowiedź zapowiadająca za dużo bajtów.
  assertStringIncludes(
    (await usage(() =>
      Promise.resolve(
        new Response("{}", {
          headers: { "content-length": String(MAX_BYTES + 1) },
        }),
      )
    )).error!,
    "za duża odpowiedź",
  );
  // Nieskończony strumień: czytanie przerwane po limicie.
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      sent += 64 * 1024;
      ctrl.enqueue(new Uint8Array(64 * 1024).fill(32));
    },
  });
  assertStringIncludes(
    (await usage(() => Promise.resolve(new Response(endless)))).error!,
    `za duże dane (ponad ${MAX_BYTES} B)`,
  );
  assert(sent <= MAX_BYTES + 3 * 64 * 1024, `wczytano ${sent} B`);
  // Usługa, która nie odpowiada: limit czasu.
  const hanging: typeof fetch = (_i, init) =>
    new Promise((_, reject) =>
      init!.signal!.addEventListener(
        "abort",
        () => reject(init!.signal!.reason),
      )
    );
  assertEquals(
    (await usage(hanging, 20)).error,
    "przekroczony czas odpowiedzi usługi",
  );

  const cache = { name: "k", type: "cache" as const, dir: "/atrapa" };
  const okFile = JSON.stringify({
    status: "ready",
    usageLimits: { checkedAt: new Date(T0).toISOString(), windows: [] },
  });
  const dir = (n: number) =>
    async function* () {
      for (let i = 0; i < n; i++) {
        yield { name: `d${String(i).padStart(3, "0")}.json`, isFile: true };
      }
    };
  // Plik ponad limit bajtów.
  const big = await collectCache(cache, T0, {
    readDir: dir(1),
    readTextFile: () => Promise.resolve(" ".repeat(MAX_BYTES + 1)),
  });
  assertEquals(big.discovered, ["d000: plik za duży"]);
  // Za dużo plików: czytamy tylko pierwsze.
  let reads = 0;
  const many = await collectCache(cache, T0, {
    readDir: dir(150),
    readTextFile: () => {
      reads++;
      return Promise.resolve(okFile);
    },
  });
  assertStringIncludes(many.error!, "za dużo plików w katalogu cache (150)");
  assertEquals(reads, MAX_FILES);
  // Przekroczony czas pracy kolektora (zegar atrapy: 4 s na plik).
  let clock = 0;
  reads = 0;
  const slow = await collectCache(cache, T0, {
    readDir: dir(10),
    clock: () => clock,
    readTextFile: () => {
      reads++;
      clock += 4_000;
      return Promise.resolve(okFile);
    },
  });
  assertStringIncludes(slow.error!, "przekroczony czas pracy kolektora");
  assertEquals(reads, 3);
  // Domyślny odczyt pliku przerywa po limicie bajtów.
  const tmp = await Deno.makeTempFile();
  await Deno.writeTextFile(tmp, " ".repeat(2048));
  await assertRejects(() => readBounded(tmp, 1024), Error, "za duże dane");
  assertEquals((await readBounded(tmp, 4096)).length, 2048);
  await Deno.remove(tmp);
});

Deno.test("limity kolektory (L1-2, runda 2): krótki napis z pliku cache nie przechodzi do statusu", async () => {
  const file = JSON.stringify({
    status: "tajnyklucz",
    usageLimits: { unavailable: { reason: "tajnehaslo", message: "x" } },
  });
  const line = parseCacheFile("k", "x", file, T0).line;
  assertEquals(line, "x: stan nieznany, limity niedostępne (inny powód)");
  const collected = await collectCache(
    { name: "k", type: "cache", dir: "/atrapa" },
    T0,
    {
      readDir: async function* () {
        yield { name: "x.json", isFile: true };
      },
      readTextFile: () => Promise.resolve(file),
    },
  );
  assert(!JSON.stringify(collected).includes("tajn"));
  // Przez źródło: ani historia, ani status.
  const w = world();
  w.raw = { "dostawca-alfa": file };
  const src = source(w);
  await src.poll(undefined);
  assert(!(await report(src)).includes("tajn"));
});

Deno.test("limity kolektory (L1-6, runda 2): sprzeczny wpis poza limitem rekordów – cała migawka niewiarygodna", () => {
  const p = config().params;
  const windows = [
    { id: "weekly", usedPercent: 10, resetsAt: "2026-01-07T12:00:00Z" },
    ...Array.from({ length: MAX_WINDOWS - 1 }, (_, i) => ({
      id: `inne${i}`,
      usedPercent: 1,
      resetsAt: "2026-01-07T12:00:00Z",
    })),
    { id: "weekly", usedPercent: 95, resetsAt: "2026-01-07T12:00:00Z" },
  ];
  const parsed = parseCacheFile(
    "k",
    "d",
    JSON.stringify({
      status: "ready",
      usageLimits: { checkedAt: new Date(T0).toISOString(), windows },
    }),
    T0,
  );
  const weekly = parsed.readings.filter((r) => r.ref === "k:d/weekly");
  assertEquals(weekly.length, 1);
  assert(parsed.readings.every((r) => r.stale));
  const m = combine(weekly, T0, p);
  assert(!m.ok);
  assertStringIncludes(m.reason, "migawka obcięta");
  assertEquals(forecast(undefined, [], m, T0, p).state, "nieznany");
  assertStringIncludes(parsed.line, "dane niewiarygodne");
  // Usługa: za dużo mierników albo okien jednego miernika.
  const meter = (id: string, n = 1) => ({
    id,
    updatedAt: new Date(T0).toISOString(),
    windows: Array.from({ length: n }, (_, i) => ({
      label: i ? `w${i}` : "weekly",
      usedPercent: 10,
      resetsAt: null,
    })),
  });
  const many = parseUsageSnapshot("u", {
    version: 1,
    meters: Array.from({ length: MAX_METERS + 1 }, (_, i) => meter(`m${i}`)),
  }, T0);
  assert(many.readings.length > 0 && many.readings.every((r) => r.stale));
  const wide = parseUsageSnapshot("u", {
    version: 1,
    meters: [meter("alfa"), meter("beta", MAX_WINDOWS + 1)],
  }, T0);
  assert(wide.readings.every((r) => r.stale));
  // Bez obcięcia: zwykłe, wiarygodne odczyty.
  assert(
    parseUsageSnapshot("u", { version: 1, meters: [meter("alfa")] }, T0)
      .readings.every((r) => !r.stale),
  );
});

Deno.test("limity kolektory (L1-13, runda 2): limit czasu obowiązuje pojedynczy odczyt", async () => {
  const cache = { name: "k", type: "cache" as const, dir: "/atrapa" };
  const okFile = JSON.stringify({
    status: "ready",
    usageLimits: {
      checkedAt: new Date(T0).toISOString(),
      windows: [{ id: "weekly", usedPercent: 5, resetsAt: null }],
    },
  });
  const one = async function* () {
    yield { name: "d.json", isFile: true };
  };
  // Jeden odczyt trwający 11 s przy limicie 10 s: wynik odrzucony.
  let clock = 0;
  const slow = await collectCache(cache, T0, {
    readDir: one,
    clock: () => clock,
    readTextFile: () => {
      clock += 11_000;
      return Promise.resolve(okFile);
    },
  });
  assertStringIncludes(slow.error!, "przekroczony czas pracy kolektora");
  assertEquals(slow.readings, []);
  // Odczyt, który wisi: przerwany po pozostałym czasie (zegar prawdziwy).
  let now = 0;
  const hung = await collectCache(cache, T0, {
    readDir: one,
    clock: () => now,
    readTextFile: () => {
      now = 10_000 - 20; // zostało 20 ms
      return new Promise<string>(() => {});
    },
  });
  assertStringIncludes(hung.error!, "przekroczony czas pracy kolektora");
  assertEquals(hung.readings, []);
});

// ------------------------------------------------------------------ prognoza

const reading = (
  used: number,
  reset: number | null,
  at = T0,
  stale = false,
): Reading => ({
  ref: "k:a/b",
  usedPercent: used,
  resetsAt: reset,
  measuredAt: at,
  stale,
});

Deno.test("limity prognoza: sprzeczne, nieświeże i bez resetu nie dają sygnału", () => {
  const p = config().params;
  const r = reading;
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
  // Bez terminu resetu albo z minionym resetem limit jest nieznany.
  const noReset = forecast(undefined, [], combine([r(20, null)], T0, p), T0, p);
  assertEquals(noReset.reason, "brak terminu resetu");
  assertEquals(noReset.state, "nieznany");
  const past = forecast(
    undefined,
    [],
    combine([r(20, T0 - HOUR)], T0, p),
    T0,
    p,
  );
  assertEquals(past.state, "nieznany");
  assertEquals(forecast(undefined, [], conflict, T0, p).state, "nieznany");
  assertEquals(
    forecast(undefined, [], combine([r(95, RESET)], T0, p), T0, p).state,
    "wyczerpane",
  );
  const cold = forecast(undefined, [], combine([r(20, RESET)], T0, p), T0, p);
  assertStringIncludes(cold.reason!, "zimny start");
});

Deno.test("limity prognoza: procent w opisie z jednym miejscem po przecinku", () => {
  assertEquals(percent(83.00994485616684), "83%");
  assertEquals(percent(87.37812345678), "87.4%");
  assertEquals(percent(11.29), "11.3%");
  const p = config().params;
  const conflict = combine(
    [reading(20.123456789, RESET), reading(30.987654321, RESET)],
    T0,
    p,
  );
  assert(!conflict.ok);
  assertStringIncludes(conflict.reason, "(20.1% / 31%)");
});

Deno.test("limity prognoza (L1-5): ograniczenie bez historii lub resetu nie zatwierdza", () => {
  const p = config().params;
  const now = T0 + 3 * HOUR;
  const short = now + 2 * HOUR;
  const m = (used: number, reset: number | null) =>
    combine([reading(used, reset, now)], now, p);
  const seg = (used: number, reset = short, step = 30 * MIN) => ({
    reset,
    samples: [0, 1, 2].map((i): Sample => [now - (2 - i) * step, used]),
  });
  // Pojedynczy świeży odczyt bez historii: brak zatwierdzenia.
  const single = limit(undefined, m(10, short), now, p);
  assert(!single.ok);
  assertEquals(single.state, "brak");
  assertStringIncludes(single.reason!, "za mało kolejnych próbek");
  // Bez resetu albo z resetem w przeszłości: nieznany (nawet z historią).
  assertEquals(limit(seg(10), m(10, null), now, p).state, "nieznany");
  const past = limit(seg(10, now - HOUR), m(10, now - HOUR), now, p);
  assert(!past.ok);
  assertEquals(past.state, "nieznany");
  // Próbki z przerwą większą niż luka się nie liczą.
  assert(!limit(seg(10, short, 2 * HOUR), m(10, short), now, p).ok);
  // Historia z innym resetem nie zatwierdza.
  assert(!limit(seg(10, short + HOUR), m(10, short), now, p).ok);
  // Kilka kolejnych próbek z tym samym resetem: zapas jest.
  const ok = limit(seg(10), m(10, short), now, p);
  assert(ok.ok);
  assertEquals(ok.reserve, 80);
  // 85% przy buforze 10: brak (za mało zapasu), nie wyczerpane.
  const thin = limit(seg(85), m(85, short), now, p);
  assertEquals(thin.state, "brak");
  assertStringIncludes(thin.reason!, "za mało zapasu w ograniczeniu");
  // 90% przy buforze 10: wyczerpane.
  assertEquals(limit(seg(90), m(90, short), now, p).state, "wyczerpane");
});

Deno.test("limity prognoza (L1-5, runda 2): starszy odczyt nie poprawia ograniczenia ani budżetu", () => {
  const p = config().params;
  const now = T0 + 3 * HOUR;
  const short = now + 2 * HOUR;
  // Historia: trzy kolejne próbki, ostatnia (teraz) 95%.
  const seg = {
    reset: short,
    samples: [20, 10, 0].map((ago): Sample => [now - ago * MIN, 95]),
  };
  // Źródło zwraca spóźniony odczyt 10% zmierzony kwadrans temu.
  const late = combine([reading(10, short, now - 15 * MIN)], now, p);
  assert(late.ok);
  const r = limit(seg, late, now, p);
  assert(!r.ok);
  assertEquals(r.state, "wyczerpane");
  assertEquals(r.used, 95);
  // Odczyt nowszy od historii liczy się normalnie.
  const fresh = combine([reading(96, short, now + MIN)], now + MIN, p);
  assertEquals(limit(seg, fresh, now + MIN, p).used, 96);

  // Historia nie przyjmuje starszego pomiaru – także z innym resetem
  // (spóźniony odczyt nie zamyka bieżącego odcinka).
  const w: WindowHistory = { closed: [] };
  assert(addSample(w, now, 95, short));
  assertEquals(addSample(w, now - 15 * MIN, 10, short), false);
  assertEquals(addSample(w, now - 15 * MIN, 10, short + 100 * HOUR), false);
  assertEquals(w.current!.samples, [[now, 95]]);
  assertEquals(w.closed.length, 0);

  // Budżet: zużycie liczone od nowszej próbki historii, nie od starego 10%.
  const hist = history(30);
  const lastUsed = hist.samples[hist.samples.length - 1][1];
  const at = T0 + 30 * HOUR;
  const old = combine([reading(10, RESET, at - 15 * MIN)], at, p);
  const f = forecast(hist, [], old, at, p);
  assertEquals(f.used, lastUsed);
});

Deno.test("limity prognoza (L1-5, runda 3): inny odczyt z tym samym czasem pomiaru to sprzeczność", () => {
  const p = config().params;
  const now = T0 + 3 * HOUR;
  const short = now + 2 * HOUR;
  // Ostatnia próbka historii: 95% zmierzone dokładnie teraz.
  const seg = {
    reset: short,
    samples: [20, 10, 0].map((ago): Sample => [now - ago * MIN, 95]),
  };
  // Źródło podaje dla tego samego czasu pomiaru 10%.
  const twin = combine([reading(10, short, now)], now, p);
  assert(twin.ok);
  const r = limit(seg, twin, now, p);
  assert(!r.ok);
  assertEquals(r.state, "nieznany");
  assertStringIncludes(r.reason!, "sprzeczne pomiary");
  // Ten sam czas i inny termin resetu – też sprzeczność.
  const moved = combine([reading(95, short + HOUR, now)], now, p);
  assertEquals(limit(seg, moved, now, p).state, "nieznany");
  // Różnica w granicach `rozbieznosc` to nie sprzeczność, ale zużycie nie
  // spada poniżej próbki z tego samego czasu.
  const close = combine([reading(93, short, now)], now, p);
  assertEquals(limit(seg, close, now, p).used, 95);

  // Budżet: to samo – inny odczyt z czasem ostatniej próbki to LIMIT NIEZNANY.
  const hist = history(30);
  const [at, used] = hist.samples[hist.samples.length - 1];
  const f = forecast(
    hist,
    [],
    combine([reading(used - 20, RESET, at)], at, p),
    at,
    p,
  );
  assertEquals(f.state, "nieznany");
  assertStringIncludes(f.reason!, "sprzeczne pomiary");
  assert(
    forecast(hist, [], combine([reading(used, RESET, at)], at, p), at, p).ok,
    "zgodny odczyt z tym samym czasem nie jest sprzecznością",
  );
});

Deno.test("limity prognoza (L1-5, runda 4): każdy kolektor sprawdzany osobno, przed połączeniem", () => {
  const p = config().params;
  const at = T0 + 3 * HOUR;
  const now = at + 5 * MIN;
  const short = at + 2 * HOUR;
  const seen = {
    "k:a/b": { at, used: 74, reset: short, account: null },
  };
  // Ten sam czas pomiaru, inne zużycie (ponad `rozbieznosc`) – sprzeczność,
  // nawet gdy drugi kolektor podaje coś zgodnego z historią.
  const other = { ...reading(71, short, at + 5 * MIN), ref: "m:a/b" };
  const twin = vet([reading(68, short, at), other], seen, now, p);
  assert(!twin.ok);
  assertEquals(
    twin.reason,
    "sprzeczne pomiary kolektora k (74% i 68% z tym samym czasem pomiaru)",
  );
  // Bez osobnej kontroli połączenie (najwyższe zużycie) sprzeczność ukrywa.
  assert(combine([reading(68, short, at), other], at + 5 * MIN, p).ok);
  // Ten sam czas, inny termin resetu – sprzeczność.
  assert(!vet([reading(74, short + HOUR, at)], seen, now, p).ok);
  // Starszy odczyt nie obniża zużycia; starszy z innym resetem – nieaktualny.
  const late = vet([reading(60, short, at - 5 * MIN)], seen, now, p);
  assert(late.ok);
  assertEquals(late.readings[0].usedPercent, 74);
  const moved = vet([reading(60, short + HOUR, at - 5 * MIN)], seen, now, p);
  assert(moved.ok);
  assertEquals(moved.readings[0].stale, true);
  // W granicach `rozbieznosc` – bez sprzeczności, ale bez spadku.
  const close = vet([reading(72, short, at)], seen, now, p);
  assert(close.ok);
  assertEquals(close.readings[0].usedPercent, 74);
  // Nowszy odczyt (także niższy: nowy odcinek) i odczyt innego konta – bez zmian.
  const newer = vet([reading(10, short, at + MIN)], seen, now, p);
  assert(newer.ok);
  assertEquals(newer.readings[0].usedPercent, 10);
  const account = vet(
    [{ ...reading(10, short, at), account: "inne" }],
    seen,
    now,
    p,
  );
  assert(account.ok);
  assertEquals(account.readings[0].usedPercent, 10);
});

Deno.test("limity prognoza (L5-7): nieświeży odczyt nie bierze udziału w kontroli kolektora", () => {
  const p = config().params;
  assertEquals(p.freshMs, 20 * MIN);
  const at = T0 + 3 * HOUR;
  const now = at + 30 * MIN;
  const short = at + 2 * HOUR;
  const seen = {
    "k:a/b": { at, used: 74, reset: short, account: null },
  };
  // Kolektor k: sprzeczny z historią, ale sprzed 30 min; m: świeży, zgodny.
  const old = reading(68, short, at);
  const fresh = { ...reading(74, short, now - MIN), ref: "m:a/b" };
  const checked = vet([old, fresh], seen, now, p);
  assert(checked.ok);
  const m = measureWindow([old, fresh], seen, now, p);
  assert(m.ok, m.ok ? "" : m.reason);
  assertEquals(m.measure.used, 74);
  assertEquals(m.measure.sources, ["m"]);
  // Ten sam sprzeczny odczyt, gdy jeszcze świeży – okno bez pomiaru.
  assert(!vet([old, fresh], seen, at + 5 * MIN, p).ok);
});

Deno.test("limity prognoza (L2-3): próg i budżet z wartości surowej, zaokrąglenie tylko w opisie", () => {
  const p = config().params;
  const now = T0 + 3 * HOUR;
  const short = now + 2 * HOUR;
  const seg = (used: number) => ({
    reset: short,
    samples: [60, 30, 0].map((ago): Sample => [now - ago * MIN, used]),
  });
  const m = (used: number) => combine([reading(used, short, now)], now, p);
  // 75,04% przy buforze 10: zapas 14,96 pp < próg 15, choć w opisie „15”.
  const edge = limit(seg(75.04), m(75.04), now, p);
  assert(!edge.ok);
  assertEquals(edge.state, "brak");
  assertEquals(edge.reserve, 15);
  assertStringIncludes(edge.reason!, "za mało zapasu w ograniczeniu");
  assert(limit(seg(75), m(75), now, p).ok);

  // Budżet okazji: część całkowita rezerwy surowej (15,96 → 15, nie 16).
  const windows = new Map([[
    "b",
    {
      window: { name: "b", role: "budzet" },
      result: { ok: true, state: "nadwyzka", reserve: 16, reserveRaw: 15.96 },
    },
  ]]);
  const pools = [{ pool: { budget: "b" }, surplus: true }];
  const out = opportunities(
    windows as unknown as Parameters<typeof opportunities>[0],
    pools as unknown as Parameters<typeof opportunities>[1],
  );
  assertEquals(out.map((o) => o.budget), [15]);
});

/** Odcinek z próbkami co pół godziny: zużycie 20 + 0,5 pp/h od T0 do `toH`. */
const history = (toH: number) => ({
  reset: RESET,
  samples: Array.from(
    { length: toH * 2 + 1 },
    (_, i): Sample => [T0 + i * HOUR / 2, 20 + 0.25 * i],
  ),
});

Deno.test("limity prognoza (L1-7): po przerwie potrzebny ciągły odcinek; przyrost od czasu pomiaru", () => {
  const p = config().params;
  // Doba historii, dwie godziny ciszy, jeden nowy odczyt: brak sygnału.
  const seg = history(24);
  const now = T0 + 26 * HOUR;
  const gap = forecast(
    seg,
    [],
    combine([reading(33, RESET, now)], now, p),
    now,
    p,
  );
  assert(!gap.ok);
  assertStringIncludes(
    gap.reason!,
    "przerwa w historii (ostatnia próbka 120 min",
  );
  seg.samples.push([now, 33]);
  const after = forecast(
    seg,
    [],
    combine([reading(33, RESET, now)], now, p),
    now,
    p,
  );
  assert(!after.ok);
  assertStringIncludes(after.reason!, "za krótka ciągła historia po przerwie");
  // Ciągłe próbki po przerwie przez `ciaglosc` przywracają sygnał.
  for (let i = 1; i <= 4; i++) seg.samples.push([now + i * HOUR / 2, 33]);
  const back = forecast(
    seg,
    [],
    combine([reading(33, RESET, now + 2 * HOUR)], now + 2 * HOUR, p),
    now + 2 * HOUR,
    p,
  );
  assert(back.ok, back.reason);

  // Bez przerwy cała historia jest ciągła: wymóg `ciaglosc` (2 h) nie
  // dotyczy krótszej, ale wystarczającej historii (tu 1 h).
  const short = { ...p, historyMs: HOUR, minSamples: 3, horizonMs: 72 * HOUR };
  const oneHour = history(1);
  const shortAt = T0 + HOUR;
  const whole = forecast(
    oneHour,
    [],
    combine([reading(20.5, RESET, shortAt)], shortAt, short),
    shortAt,
    short,
  );
  assert(whole.ok, whole.reason);

  // Pomiar sprzed 19 min (jeszcze świeży): przyrost liczony od chwili pomiaru,
  // nie od teraz. Tempo 12 pp/dobę × 1,25 = 15 pp/dobę, do resetu 36 h od
  // pomiaru: 32 + 15 × 1,5 = 54,5 (od teraz wyszłoby 54,3).
  const measuredAt = T0 + 24 * HOUR;
  const later = measuredAt + 19 * MIN;
  const f = forecast(
    history(24),
    [],
    combine([reading(32, RESET, measuredAt)], later, p),
    later,
    p,
  );
  assert(f.ok, f.reason);
  assertEquals(f.ratePerDay, 15);
  assertEquals(f.projected, 54.5);
  assertEquals(f.reserve, 35.5);
});

// ------------------------------------------------------------------- historia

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

Deno.test("limity historia (L1-14): zapis do skutku przy krótkich zapisach", async () => {
  const data = new TextEncoder().encode("0123456789".repeat(10));
  const got: number[] = [];
  let calls = 0;
  await writeAll({
    write: (chunk) => {
      calls++;
      const n = Math.min(7, chunk.length);
      got.push(...chunk.subarray(0, n));
      return Promise.resolve(n);
    },
  }, data);
  assertEquals(new Uint8Array(got), data);
  assertEquals(calls, Math.ceil(data.length / 7));
  // Zapis bez postępu to błąd, nie pętla bez końca.
  await assertRejects(
    () => writeAll({ write: () => Promise.resolve(0) }, data),
    Error,
    "nie robi postępu",
  );
});

// ---------------------------------------------------------- źródło: przebiegi

Deno.test("limity: zimny start nie budzi; po dobie online sygnał z rezerwą, budżetem i pracami", async () => {
  const w = world();
  const src = source(w);
  const { items, cursor } = await run(w, src, 0, 34, (h) => linear(w, h));
  const first = items.findIndex((list) => list.length > 0);
  assertEquals(first, 48, "sygnał dopiero po dobie historii");
  assertEquals(items[first].length, 1);
  const alfa = items[first][0];
  assertEquals(win(alfa), "alfa-tydzien");
  assertStringIncludes(alfa.fields.okno, "rezerwa");
  assertStringIncludes(alfa.fields.budzet, "najwyżej 35 pp okna alfa-tydzien");
  assertStringIncludes(
    alfa.fields["zakres alfa"],
    "hosty: host-a, host-b; prace: weryfikacja | testy (tylko te typy pracy)",
  );
  const at = T0 + 24 * HOUR;
  assertEquals(alfa.fields.wazny_do, iso(at + 2 * HOUR));
  assertEquals(alfa.expires, at + 2 * HOUR);
  assertEquals(JSON.parse(alfa.check!).window, "alfa-tydzien");
  // Deduplikacja (L1-10): ta sama okazja nie wraca – ani w odstępie, ani po
  // nim (do 34 h budżet rośnie o mniej niż `zmiana`).
  assertEquals(items.slice(first + 1).flat(), []);
  // Pula bez przypisanych prac i środki przedpłacone nigdy nie dają sygnału.
  const text = await report(src);
  assertStringIncludes(text, "kolektor host-a (cache): zdrowy");
  assertStringIncludes(text, "wylaczony: wyłączony");
  assertStringIncludes(
    text,
    "alfa (subskrypcja; host-a, host-b; budżet alfa-tydzien): NADWYŻKA",
  );
  assertStringIncludes(
    text,
    "saldo (przedplata; host-a): BEZ SYGNAŁÓW – środki przedpłacone",
  );
  assertStringIncludes(
    text,
    "gamma (subskrypcja; host-a; budżet gamma-tydzien): LIMIT NIEZNANY – gamma-tydzien: brak odczytu",
  );
  assert(!text.includes("nie-czytac"));

  // L1-10: istotny wzrost budżetu po odstępie wraca; przed odstępem – nie.
  const signal = (cursor as {
    signals: Record<
      string,
      { at: number; budget: number; identity: string; raw?: number }
    >;
  }).signals["alfa-tydzien"];
  const variant = (change: Partial<typeof signal>) => ({
    // Zgłoszony budżet z wartością surową (porównania z progiem).
    signals: {
      "alfa-tydzien": {
        ...signal,
        ...(change.budget !== undefined ? { raw: change.budget } : {}),
        ...change,
      },
    },
  });
  w.now += HOUR / 2;
  linear(w, 34.5);
  assertEquals(
    (await src.poll(
      variant({ budget: signal.budget - 1, at: w.now - 7 * HOUR }),
    )).items,
    [],
    "wzrost mniejszy niż zmiana",
  );
  assertEquals(
    (await src.poll(variant({ budget: signal.budget - 10, at: w.now - HOUR })))
      .items,
    [],
    "w odstępie nawet duży wzrost nie wraca",
  );
  assertEquals(
    (await src.poll(
      variant({ budget: signal.budget - 10, at: w.now - 7 * HOUR }),
    )).items.map(win),
    ["alfa-tydzien"],
  );
  assertEquals(
    (await src.poll(variant({ identity: "inne", at: w.now - HOUR }))).items
      .map(win),
    ["alfa-tydzien"],
    "inna tożsamość okna = nowa okazja",
  );
  // L3-1: próg `zmiana` (5 pp) na wartościach surowych, nie zaokrąglonych.
  const current = (await src.poll({ signals: {} })).items.find((i) =>
    win(i) === "alfa-tydzien"
  )!;
  const raw = JSON.parse(current.check!).raw as number;
  assertEquals(
    (await src.poll(variant({
      at: w.now - 7 * HOUR,
      budget: Math.floor(raw) - 5,
      raw: raw - 4.9,
    }))).items,
    [],
    "surowy wzrost 4,9 pp (po zaokrągleniu 5 pp) to za mało",
  );
  assertEquals(
    (await src.poll(variant({
      at: w.now - 7 * HOUR,
      budget: Math.floor(raw - 5.1),
      raw: raw - 5.1,
    }))).items.map(win),
    ["alfa-tydzien"],
    "surowy wzrost 5,1 pp wystarcza",
  );
});

Deno.test("limity: szybkie zużycie nie daje sygnału (brak nadwyżki)", async () => {
  const w = world();
  const src = source(w);
  const { items } = await run(w, src, 0, 26, (h) => {
    w.cache["dostawca-alfa"] = { weekly: [20 + 1.5 * h, RESET] };
    w.usage.alfa = { weekly: [20 + 1.5 * h, RESET] };
  });
  assertEquals(items.flat(), []);
  assertStringIncludes(
    await report(src),
    "alfa (subskrypcja; host-a, host-b; budżet alfa-tydzien): BRAK NADWYŻKI – alfa-tydzien: brak nadwyżki",
  );
});

Deno.test("limity: offline i nieświeże dane nie budzą; status pokazuje problem", async () => {
  const w = world();
  const src = source(w);
  // Doba historii, potem obie maszyny milkną: cache zamarza, usługa nie odpowiada.
  let frozen = 0;
  w.cacheAt = () => frozen || w.now;
  const { items } = await run(w, src, 0, 26, (h) => {
    linear(w, h);
    if (h >= 23.5) {
      frozen ||= w.now;
      w.usageDown = true;
    }
  });
  assertEquals(items.flat(), []);
  const text = await report(src);
  assertStringIncludes(
    text,
    "kolektor uslugi (usage): PROBLEM; odczyt nieudany",
  );
  assertStringIncludes(text, "błąd: brak połączenia z usługą");
  assertStringIncludes(text, "LIMIT NIEZNANY – alfa-tydzien: dane nieświeże");
});

Deno.test("limity (L1-12): udany odczyt starego pomiaru to PROBLEM, wiek pomiaru osobno", async () => {
  const w = world();
  const src = source(w);
  w.cacheAt = () => T0;
  await run(w, src, 0, 1, (h) => linear(w, h));
  const text = await report(src);
  assertStringIncludes(
    text,
    "kolektor host-a (cache): PROBLEM (odpowiada, dane nieświeże); odczyt udany",
  );
  assertStringIncludes(
    text,
    `najnowszy wiarygodny pomiar ${iso(T0)} (60 min temu, nieświeży)`,
  );
  assertStringIncludes(text, "kolektor uslugi (usage): zdrowy; odczyt udany");
});

Deno.test("limity (L1-12, runda 2): świeża odpowiedź z samymi nieświeżymi danymi to nie „zdrowy”", async () => {
  const w = world();
  const src = source(w);
  await run(w, src, 0, 0, (h) => linear(w, h));
  assertStringIncludes(
    await report(src),
    "kolektor uslugi (usage): zdrowy; odczyt udany",
  );
  // Pięć minut później usługa odpowiada, ale wszystkie mierniki są `stale`;
  // poprzedni wiarygodny pomiar jest wciąż w oknie świeżości.
  w.usageStale = true;
  await run(w, src, 5 / 60, 5 / 60, (h) => linear(w, h));
  const text = await report(src);
  assertStringIncludes(
    text,
    "kolektor uslugi (usage): PROBLEM (odpowiada, dane nieświeże); odczyt udany",
  );
  assert(!text.includes("kolektor uslugi (usage): zdrowy"));
});

Deno.test("limity (L1-12, runda 3): odpowiedź z samym pomiarem starszym niż świeżość (bez flagi stale) to nie „zdrowy”", async () => {
  const w = world();
  const src = source(w);
  await run(w, src, 0, 0, (h) => linear(w, h));
  assertStringIncludes(
    await report(src),
    "kolektor uslugi (usage): zdrowy; odczyt udany",
  );
  // Pięć minut później usługa odpowiada bez flagi `stale`, ale z pomiarem
  // sprzed 21 min (świeżość 20 min); poprzedni pomiar wciąż jest świeży.
  w.now = T0 + 5 * MIN;
  w.usageAt = () => w.now - 21 * MIN;
  linear(w, 5 / 60);
  await src.poll(undefined);
  const text = await report(src);
  assertStringIncludes(
    text,
    "kolektor uslugi (usage): PROBLEM (odpowiada, dane nieświeże); odczyt udany",
  );
  assert(!text.includes("kolektor uslugi (usage): zdrowy"));
});

Deno.test("limity (L2-1): świeżość liczona zegarem po odczycie kolektorów", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, { dataDir: dir, config: USAGE_ONLY });
  // Usługa odpowiada pomiarem z chwili zapytania, ale odpowiedź idzie 25 min
  // (świeżość 20 min): pomiar jest już nieświeży i nie trafia do historii.
  w.respond = () => {
    const body = {
      version: 1,
      meters: [{
        id: "alfa",
        stale: false,
        error: null,
        updatedAt: new Date(w.now).toISOString(),
        windows: [{
          label: "weekly",
          usedPercent: 20,
          resetsAt: new Date(T0 + 3 * 24 * HOUR).toISOString(),
        }],
      }],
    };
    w.now += 25 * MIN;
    return Response.json(body);
  };
  await src.poll(null);
  const saved = await savedHistory(dir);
  assertEquals(saved.windows.tydzien.current, undefined);
  assertEquals(saved.collectors.uslugi.lastTry, T0 + 25 * MIN);
});

Deno.test("limity: wspólne konto na dwóch maszynach – jedno okno, sprzeczne pomiary blokują", async () => {
  const w = world();
  const src = source(w);
  const { items } = await run(w, src, 0, 26, (h) => {
    linear(w, h);
    // Druga maszyna (usługa) widzi to samo konto inaczej: sprzeczność.
    if (h >= 20) w.usage.alfa = { weekly: [60, RESET] };
  });
  assertEquals(items.flat(), []);
  assertStringIncludes(
    await report(src),
    "LIMIT NIEZNANY – alfa-tydzien: sprzeczne pomiary",
  );
  // Gdy jedna maszyna jest offline, druga wystarcza (to to samo okno).
  const w2 = world();
  const r2 = await run(w2, source(w2), 0, 26, (h) => {
    linear(w2, h);
    w2.usageDown = h >= 20;
  });
  assertEquals(r2.items.flat().map(win), ["alfa-tydzien"]);
});

Deno.test("limity (L1-5, runda 4): sprzeczność jednego kolektora nie znika po połączeniu z drugim; odrzucony odczyt nie zmienia historii", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, { dataDir: dir });
  const first = await run(w, src, 0, 26, (h) => linear(w, h));
  // Oba kolektory: 74% w chwili T.
  const t = T0 + 26.25 * HOUR;
  w.now = t;
  w.cacheAt = () => t;
  w.usageAt = () => t;
  w.cache["dostawca-alfa"] = { weekly: [74, RESET] };
  w.usage.alfa = { weekly: [74, RESET] };
  const second = await src.poll(first.cursor);
  const before = (await savedHistory(dir)).windows["alfa-tydzien"];
  // Pierwszy podaje 68% nadal dla T, drugi 71% dla T+5 min.
  w.now = t + 10 * MIN;
  w.cache["dostawca-alfa"] = { weekly: [68, RESET] };
  w.usage.alfa = { weekly: [71, RESET] };
  w.usageAt = () => t + 5 * MIN;
  const third = await src.poll(second.cursor);
  assertEquals(third.items, []);
  assertStringIncludes(
    await report(src),
    "LIMIT NIEZNANY – alfa-tydzien: sprzeczne pomiary kolektora host-a (74% i 68% z tym samym czasem pomiaru)",
  );
  const after = (await savedHistory(dir)).windows["alfa-tydzien"];
  assertEquals(after.current, before.current, "historia bez zmian");
  assertEquals(after.seen, before.seen);
});

Deno.test("limity (L1-9 b, runda 4): świeży odczyt innego konta odrzucony jako sprzeczny nie zmienia znacznika ani historii", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  w.account = { "dostawca-alfa": { fingerprint: "odcisk-pierwszy" } };
  const src = source(w, { dataDir: dir });
  const { cursor } = await run(w, src, 0, 26, (h) => linear(w, h));
  const before = (await savedHistory(dir)).windows["alfa-tydzien"];
  assert(before.current!.samples.length > 10);
  // Plik cache: inne konto, bez terminu resetu; usługa Usage – stare konto
  // z resetem. Odczyty sprzeczne, więc żaden nie jest przyjęty.
  w.account["dostawca-alfa"] = { fingerprint: "odcisk-drugi" };
  const late = await run(w, src, 26.5, 27, (h) => {
    linear(w, h);
    w.cache["dostawca-alfa"] = { weekly: [20 + 0.5 * h, null] };
  }, cursor);
  assertEquals(late.items.flat(), []);
  assertStringIncludes(
    await report(src),
    "alfa-tydzien: sprzeczne pomiary (termin resetu)",
  );
  const saved = (await savedHistory(dir)).windows["alfa-tydzien"];
  assertEquals(saved.epoch, undefined, "znacznik konta bez zmian");
  assertEquals(saved.accounts, before.accounts);
  assertEquals(saved.current, before.current, "historia bez zmian");
  // Kontrola: gdy odczyty są zgodne, zmiana konta jest przyjęta.
  await run(w, src, 27.5, 27.5, (h) => linear(w, h), late.cursor);
  assertEquals((await savedHistory(dir)).windows["alfa-tydzien"].epoch, 1);
});

Deno.test("limity (L1-9 b, runda 5): odczyt innego konta bez przyszłego resetu nie zeruje historii ani nie zmienia znacznika", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  w.account = { "dostawca-alfa": { fingerprint: "odcisk-pierwszy" } };
  const src = source(w, { dataDir: dir });
  const { cursor } = await run(w, src, 0, 26, (h) => linear(w, h));
  const before = (await savedHistory(dir)).windows["alfa-tydzien"];
  assert(before.current!.samples.length > 10);
  // Usługa Usage niedostępna; świeży plik cache: inne konto, bez resetu.
  w.account["dostawca-alfa"] = { fingerprint: "odcisk-drugi" };
  const late = await run(w, src, 26.5, 27, (h) => {
    linear(w, h);
    w.usageDown = true;
    w.cache["dostawca-alfa"] = { weekly: [20 + 0.5 * h, null] };
  }, cursor);
  assertEquals(late.items.flat(), []);
  const saved = (await savedHistory(dir)).windows["alfa-tydzien"];
  assertEquals(saved.epoch, undefined, "znacznik konta bez zmian");
  assertEquals(saved.accounts, before.accounts);
  assertEquals(saved.current, before.current, "historia bez zmian");
  // Kontrola: ten sam odczyt z terminem resetu – zmiana konta przyjęta.
  await run(w, src, 27.5, 27.5, (h) => {
    linear(w, h);
    w.usageDown = true;
  }, late.cursor);
  assertEquals((await savedHistory(dir)).windows["alfa-tydzien"].epoch, 1);
});

Deno.test("limity (L1-3): dowiązanie do tego samego katalogu nie daje drugiego budżetu", async () => {
  const text = `${PARAMS}
[[kolektor]]
nazwa = "a"
typ = "cache"
katalog = "/atrapa/a"
[[kolektor]]
nazwa = "b"
typ = "cache"
katalog = "/atrapa/b"
[[okno]]
nazwa = "pierwsze"
konto = "k1"
pomiary = ["a:dostawca-alfa/weekly"]
[[okno]]
nazwa = "drugie"
konto = "k2"
pomiary = ["b:dostawca-alfa/weekly"]
[[pula]]
nazwa = "p1"
modele = "M"
hosty = ["a"]
prace = ["x"]
budzet = "pierwsze"
[[pula]]
nazwa = "p2"
modele = "M"
hosty = ["b"]
prace = ["x"]
budzet = "drugie"
`;
  const w = world();
  const src = source(w, {
    config: text,
    realPath: () => Promise.resolve("/atrapa/prawdziwy"),
  });
  const { items } = await run(w, src, 0, 26, (h) => linear(w, h));
  assertEquals(items.flat().map(win), ["pierwsze"]);
  const out = await report(src);
  assertStringIncludes(out, "kolektor b (cache): PROBLEM; odczyt nieudany");
  assertStringIncludes(out, "to samo źródło co kolektor a");
  assertStringIncludes(out, "drugie: brak odczytu");
});

/** Wspólne okno dwóch zakresów i dodatkowe okno tylko jednego z nich. */
const SHARED = `${PARAMS}
[[kolektor]]
nazwa = "host-a"
typ = "cache"
katalog = "/atrapa/cache"
[[okno]]
nazwa = "wspolne"
pomiary = ["host-a:konto/weekly"]
[[okno]]
nazwa = "tylko-a"
pomiary = ["host-a:konto/model-a"]
[[pula]]
nazwa = "a"
modele = "Model A"
hosty = ["host-a"]
prace = ["przeglad"]
budzet = "wspolne"
ograniczenia = ["tylko-a"]
[[pula]]
nazwa = "b"
modele = "Model B"
hosty = ["host-a"]
prace = ["testy"]
budzet = "wspolne"
`;

Deno.test("limity (L1-4): wspólne okno opisane raz; wyczerpane okno A nie blokuje B", async () => {
  const w = world();
  const src = source(w, { config: SHARED });
  let modelA = 95;
  const set = (h: number) => {
    w.cache.konto = {
      weekly: [20 + 0.5 * h, RESET],
      "model-a": [modelA, RESET],
    };
  };
  const { items, cursor } = await run(w, src, 0, 26, set);
  // Jeden sygnał na okno, budżet podany raz, A pominięte z powodem.
  assertEquals(items.flat().length, 1);
  const item = items.flat()[0];
  assertEquals(win(item), "wspolne");
  assertStringIncludes(item.fields.budzet, "najwyżej 35 pp okna wspolne");
  assertStringIncludes(item.fields.budzet, "łącznie dla wszystkich zakresów");
  assertEquals(
    Object.keys(item.fields).filter((k) => k.startsWith("zakres")),
    ["zakres b"],
  );
  assertStringIncludes(
    item.fields.pominiete,
    "a (tylko-a: ograniczenie wyczerpane",
  );
  assertEquals(JSON.parse(item.check!).scopes, ["b"]);
  const text = await report(src);
  assertStringIncludes(
    text,
    "a (subskrypcja; host-a; budżet wspolne, ograniczenia tylko-a): WYCZERPANE",
  );
  assertStringIncludes(
    text,
    "b (subskrypcja; host-a; budżet wspolne): NADWYŻKA",
  );

  // Okno A z zapasem: ten sam budżet, oba zakresy; nowy zakres to istotna
  // zmiana, ale dopiero po odstępie.
  modelA = 30;
  const next = await run(w, src, 26.5, 32.5, set, cursor);
  const again = next.items.flat();
  assertEquals(again.length, 1);
  assertEquals(
    next.items.findIndex((l) => l.length > 0),
    7,
    "po odstępie 6 h od pierwszego sygnału (24 h)",
  );
  assertEquals(
    Object.keys(again[0].fields).filter((k) => k.startsWith("zakres")),
    ["zakres a", "zakres b"],
  );
  assertStringIncludes(
    again[0].fields["zakres a"],
    "ograniczenia: tylko-a zużyte 30%, najwyżej 60 pp ponad bufor",
  );
  // Budżet nie jest podawany osobno dla każdego zakresu.
  assertEquals(
    Object.values(again[0].fields).filter((v) => v.includes("pp okna")).length,
    1,
  );
});

Deno.test("limity (L1-11): przecięcie krótkiego i długiego okna, ważność do najbliższego resetu", async () => {
  const w = world();
  const src = source(w);
  const set = (h: number) => {
    linear(w, h);
    w.cache["dostawca-beta"] = {
      weekly: [10 + 0.4 * h, RESET],
      // Krótkie okno: do 26 h wyczerpane, potem nowe okno z zapasem.
      "5h": h < 26 ? [95, T0 + 26 * HOUR] : [30, T0 + 28.5 * HOUR],
    };
  };
  const first = await run(w, src, 0, 25.5, set);
  assert(
    first.items.flat().every((i) => win(i) !== "beta-tydzien"),
    "krótkie okno wyczerpane",
  );
  assertStringIncludes(
    await report(src),
    "beta (subskrypcja; host-a; budżet beta-tydzien, ograniczenia beta-5h): WYCZERPANE – beta-5h: ograniczenie wyczerpane",
  );
  const next = await run(w, src, 26, 27, set, first.cursor);
  // Nowe krótkie okno potrzebuje kilku kolejnych próbek (26; 26,5; 27).
  assertEquals(next.items[0], []);
  assertEquals(next.items[1], []);
  const beta = next.items[2].find((i) => win(i) === "beta-tydzien")!;
  assertStringIncludes(
    beta.fields["zakres beta"],
    "ograniczenia: beta-5h zużyte 30%, najwyżej 60 pp ponad bufor",
  );
  assertStringIncludes(
    beta.fields["zakres beta"],
    "prace: implementacja | testy (tylko te typy pracy)",
  );
  // Każde okno ma własny termin ważności: beta do resetu krótkiego okna,
  // alfa (osobny sygnał) do własnej ważności.
  assertEquals(beta.expires, T0 + 28.5 * HOUR);
  const alfa = first.items.flat().find((i) => win(i) === "alfa-tydzien")!;
  assertEquals(alfa.expires, T0 + 26 * HOUR);
});

Deno.test("limity (L3-1): ponowna ocena sprawdza konto, reset i zapas każdego ograniczenia", async () => {
  // Ograniczenie z innego konta niż budżet: zmiana konta ograniczenia nie
  // dotyka okna budżetu.
  const cfg = CONFIG.replace(
    'pomiary = ["host-a:dostawca-beta/5h"]',
    'pomiary = ["host-a:dostawca-delta/5h"]',
  );
  const cases: [string, string | null][] = [
    ["bez zmian", null],
    ["konto i reset", "zmieniło się konto okna beta-5h"],
    ["reset", "zmienił się termin resetu okna beta-5h"],
    ["zapas", "zapas ograniczenia beta-5h spadł z 80 do 30 pp"],
  ];
  for (const [variant, expected] of cases) {
    const w = world();
    w.account = { "dostawca-delta": { fingerprint: "odcisk-pierwszy" } };
    const src = source(w, { config: cfg });
    let used = 10;
    let reset = T0 + 40 * HOUR;
    const set = (h: number) => {
      linear(w, h);
      w.cache["dostawca-beta"] = { weekly: [10 + 0.4 * h, RESET] };
      w.cache["dostawca-delta"] = { "5h": [used, reset] };
    };
    const first = await run(w, src, 0, 25.5, set);
    const beta = first.items.flat().find((i) => win(i) === "beta-tydzien")!;
    assertStringIncludes(
      beta.fields["zakres beta"],
      "beta-5h zużyte 10%, najwyżej 80 pp ponad bufor",
    );
    if (variant !== "bez zmian") used = 60;
    if (variant === "konto i reset") {
      w.account["dostawca-delta"] = { fingerprint: "odcisk-drugi" };
    }
    if (variant === "konto i reset" || variant === "reset") reset += HOUR;
    if (variant === "reset") used = 10;
    // Trzy próbki po zmianie: ograniczenie znów ma ocenę.
    await run(w, src, 26, 27, set, first.cursor);
    assertEquals(await src.revalidate(beta.check!), expected, variant);
    if (variant === "bez zmian") {
      // Dostawa sprzed tej kontroli (bez danych okien) jest wycofywana.
      const { windows: _, ...old } = JSON.parse(beta.check!);
      assertEquals(
        await src.revalidate(JSON.stringify(old)),
        "dane sygnału sprzed kontroli ograniczeń",
      );
    }
  }
});

Deno.test("limity (L3-1, runda 4): zapas ograniczenia porównywany bez zaokrągleń (80,9 → 75,2 pp przy zmiana = 5,5)", async () => {
  const cfg = CONFIG.replace(
    'pomiary = ["host-a:dostawca-beta/5h"]',
    'pomiary = ["host-a:dostawca-delta/5h"]',
  ).replace('ciaglosc = "2h"', 'ciaglosc = "2h"\nzmiana = 5.5');
  const cases: [number, string | null][] = [
    [14.3, null],
    [14.8, "zapas ograniczenia beta-5h spadł z 80 do 75 pp"],
  ];
  for (const [after, expected] of cases) {
    const w = world();
    const src = source(w, { config: cfg });
    let used = 9.1;
    const set = (h: number) => {
      linear(w, h);
      w.cache["dostawca-beta"] = { weekly: [10 + 0.4 * h, RESET] };
      w.cache["dostawca-delta"] = { "5h": [used, T0 + 40 * HOUR] };
    };
    const first = await run(w, src, 0, 25.5, set);
    const beta = first.items.flat().find((i) => win(i) === "beta-tydzien")!;
    assertStringIncludes(
      beta.fields["zakres beta"],
      "beta-5h zużyte 9.1%, najwyżej 80.9 pp ponad bufor",
    );
    used = after;
    await run(w, src, 26, 27, set, first.cursor);
    assertEquals(await src.revalidate(beta.check!), expected, String(after));
  }
});

Deno.test("limity (L3-1, runda 4): przeniesienie puli na inne ograniczenie wycofuje sygnał, choć dawne okno dalej używa inna pula", async () => {
  const cfg = (constraint: string) =>
    CONFIG.replace(
      'pomiary = ["host-a:dostawca-beta/5h"]',
      'pomiary = ["host-a:dostawca-delta/5h"]\n\n[[okno]]\nnazwa = "beta-2h"\npomiary = ["host-a:dostawca-delta/2h"]',
    ).replace(
      'ograniczenia = ["beta-5h"]',
      `ograniczenia = ["${constraint}"]`,
    ) +
    `\n[[pula]]\nnazwa = "epsilon"\nmodele = "Model Epsilon"\nhosty = ["host-a"]\nbudzet = "gamma-tydzien"\nograniczenia = ["beta-5h", "beta-2h"]\n`;
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, { dataDir: dir, config: cfg("beta-5h") });
  const set = (h: number) => {
    linear(w, h);
    w.cache["dostawca-beta"] = { weekly: [10 + 0.4 * h, RESET] };
    w.cache["dostawca-delta"] = {
      "5h": [10, T0 + 40 * HOUR],
      "2h": [10, T0 + 40 * HOUR],
    };
  };
  const first = await run(w, src, 0, 25.5, set);
  const beta = first.items.flat().find((i) => win(i) === "beta-tydzien")!;
  assertEquals(await src.revalidate(beta.check!), null, "bez zmian");
  // Ten sam budżet, te same okna w konfiguracji, inne przypisanie do puli.
  const moved = source(w, { dataDir: dir, config: cfg("beta-2h") });
  await run(w, moved, 26, 27, set, first.cursor);
  assertEquals(
    await moved.revalidate(beta.check!),
    "zmieniły się okna przypisane do zakresów okna beta-tydzien",
  );
});

Deno.test("limity (L1-9): zmiana źródła okna = zimny start historii i deduplikacji", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const a = source(w, { dataDir: dir });
  const before = await run(w, a, 0, 26, (h) => linear(w, h));
  assertEquals(before.items.flat().map(win), ["alfa-tydzien"]);
  // Inne konto (etykieta) albo inny zestaw pomiarów: historia nie przechodzi.
  for (
    const changed of [
      CONFIG.replace(
        'nazwa = "alfa-tydzien"',
        'nazwa = "alfa-tydzien"\nkonto = "inne"',
      ),
      CONFIG.replace(
        '["host-a:dostawca-alfa/weekly", "uslugi:alfa/weekly"]',
        '["host-a:dostawca-alfa/weekly"]',
      ),
    ]
  ) {
    const b = source(w, { dataDir: dir, config: changed });
    w.now += HOUR / 2;
    linear(w, (w.now - T0) / HOUR);
    const r = await b.poll(before.cursor);
    assertEquals(r.items, []);
    // Jedyna próbka to bieżący odczyt: stara doba historii nie przeszła.
    assertStringIncludes(
      await report(b),
      "alfa-tydzien: za krótka historia (0 h, 1 próbek",
    );
    assertEquals(
      (r.cursor as { signals: Record<string, unknown> }).signals,
      {},
      "zgłoszenie dla starej tożsamości zapomniane",
    );
  }
});

Deno.test("limity (L1-9, runda 2): inne konto w tym samym oknie i resecie = zimny start, stary sygnał wycofany", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  w.account = {
    "dostawca-alfa": {
      fingerprint: "odcisk-pierwszy",
      auth: { email: "pierwsze@example.com", workspaceId: "przestrzen-1" },
    },
  };
  const src = source(w, { dataDir: dir });
  const before = await run(w, src, 0, 26, (h) => linear(w, h));
  const signal = before.items.flat().find((i) => win(i) === "alfa-tydzien")!;
  assert(signal, "kontrola: bez zmiany konta jest sygnał");
  // To samo okno, ten sam reset, zużycie bez spadku – ale inne konto.
  w.account["dostawca-alfa"] = {
    fingerprint: "odcisk-drugi",
    auth: { email: "drugie@example.com", workspaceId: "przestrzen-1" },
  };
  w.now += HOUR / 2;
  linear(w, (w.now - T0) / HOUR);
  assertEquals(
    await src.revalidate(signal.check!),
    "zmieniło się konto okna alfa-tydzien",
  );
  const after = await run(w, src, 27, 30, (h) => linear(w, h), before.cursor);
  assertEquals(after.items.flat().filter((i) => win(i) === "alfa-tydzien"), []);
  assertStringIncludes(
    await report(src),
    "alfa-tydzien: za krótka historia",
  );
  const saved = await savedHistory(dir);
  assertEquals(saved.windows["alfa-tydzien"].epoch, 1);
  assertEquals(saved.windows["alfa-tydzien"].closed, []);
  // Znacznik konta to skrót: żadne dane źródłowe nie trafiają do historii.
  const raw = await Deno.readTextFile(
    `${dir}/limity/${[...Deno.readDirSync(`${dir}/limity`)][0].name}`,
  );
  for (const secret of ["odcisk", "example.com", "przestrzen"]) {
    assert(!raw.includes(secret), secret);
  }
  for (const tag of Object.values(saved.windows["alfa-tydzien"].accounts!)) {
    assert(tag === null || /^[0-9a-f]{32}$/.test(tag), String(tag));
  }
  // Inne okna (inne konta) nie tracą historii.
  assertEquals(saved.windows["beta-tydzien"].epoch, undefined);
});

Deno.test("limity (L1-2, runda 3): powód niedostępności spoza listy w zapisanym stanie nie jest pokazywany", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  await run(w, source(w, { dataDir: dir }), 0, 0, (h) => linear(w, h));
  const file = `${dir}/limity/${
    [...Deno.readDirSync(`${dir}/limity`)][0].name
  }`;
  const saved = JSON.parse(await Deno.readTextFile(file));
  saved.collectors["host-a"].discovered = [
    "dostawca-x: gotowy, limity niedostępne (tekst-z-pliku konto@example.com)",
    "dostawca-y: stan-z-pliku, limity niedostępne (nieudane sprawdzenie limitów)",
    "dostawca-z: gotowy, limity niedostępne (dostawca nie podaje limitów)",
  ];
  await Deno.writeTextFile(file, JSON.stringify(saved));
  const text = await report(source(w, { dataDir: dir }));
  assert(!text.includes("tekst-z-pliku"), text);
  assert(!text.includes("konto@example.com"), text);
  assert(!text.includes("stan-z-pliku"), text);
  assertStringIncludes(
    text,
    "dostawca-x: gotowy, limity niedostępne (inny powód)",
  );
  assertStringIncludes(
    text,
    "dostawca-y: stan nieznany, limity niedostępne (nieudane sprawdzenie limitów)",
  );
  assertStringIncludes(
    text,
    "dostawca-z: gotowy, limity niedostępne (dostawca nie podaje limitów)",
  );
});

Deno.test("limity (L1-9, runda 3): adres usługi (z zapytaniem) ani katalog cache nie trafiają do stanu, kursora, kolejki ani statusu", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, {
    dataDir: dir,
    config: CONFIG.replace(
      'adres = "https://usage.example.test/v1/usage"',
      'adres = "https://usage.example.test/v1/usage?klucz=zapytanie-tajne"',
    ),
  });
  const { items, cursor } = await run(w, src, 0, 26, (h) => linear(w, h));
  const all = items.flat();
  assert(all.length, "kontrola: jest sygnał");
  const dump = [
    await Deno.readTextFile(
      `${dir}/limity/${[...Deno.readDirSync(`${dir}/limity`)][0].name}`,
    ),
    JSON.stringify(cursor),
    JSON.stringify(all),
    await report(src),
    (await src.dryRun()).lines.join("\n"),
  ].join("\n");
  for (
    const secret of [
      "usage.example.test",
      "zapytanie-tajne",
      "/v1/usage",
      "/atrapa/cache",
    ]
  ) {
    assert(!dump.includes(secret), secret);
  }
  assertEquals(await src.revalidate(all[all.length - 1].check!), null);
});

Deno.test("limity (L1-9, runda 3): nieświeży pomiar innego konta nie zmienia znacznika ani historii", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  w.account = { "dostawca-alfa": { fingerprint: "odcisk-pierwszy" } };
  const src = source(w, { dataDir: dir });
  const { cursor } = await run(w, src, 0, 26, (h) => linear(w, h));
  const before = (await savedHistory(dir)).windows["alfa-tydzien"];
  assert(before.current!.samples.length > 10);
  // Plik cache: inne konto, ale pomiar sprzed 21 min (świeżość 20 min);
  // usługa Usage daje świeży odczyt tego okna.
  w.account["dostawca-alfa"] = { fingerprint: "odcisk-drugi" };
  w.cacheAt = () => w.now - 21 * MIN;
  const late = await run(w, src, 26.5, 27, (h) => linear(w, h), cursor);
  const saved = (await savedHistory(dir)).windows["alfa-tydzien"];
  assertEquals(saved.epoch, undefined, "znacznik konta bez zmian");
  assertEquals(saved.accounts, before.accounts);
  assert(saved.current!.samples.length > before.current!.samples.length);
  // Kontrola: ten sam pomiar innego konta, gdy jest świeży – zimny start.
  w.cacheAt = () => w.now;
  await run(w, src, 27.5, 27.5, (h) => linear(w, h), late.cursor);
  assertEquals((await savedHistory(dir)).windows["alfa-tydzien"].epoch, 1);
});

Deno.test("limity (L1-9, runda 2): historia sprzed znaczników konta przyjęta bez zerowania, tylko raz", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, { dataDir: dir });
  await run(w, src, 0, 20, (h) => linear(w, h));
  // Stan zapisany przez poprzednią wersję: bez `accounts` i `epoch`.
  const [file] = [...Deno.readDirSync(`${dir}/limity`)];
  const path = `${dir}/limity/${file.name}`;
  const old = JSON.parse(await Deno.readTextFile(path));
  for (const wh of Object.values(old.windows) as Record<string, unknown>[]) {
    delete wh.accounts;
    delete wh.epoch;
  }
  await Deno.writeTextFile(path, JSON.stringify(old));
  const fresh = source(w, { dataDir: dir });
  const next = await run(w, fresh, 20.5, 26, (h) => linear(w, h));
  assertEquals(next.items.flat().map(win), ["alfa-tydzien"]);
  let saved = await savedHistory(dir);
  assertEquals(saved.windows["alfa-tydzien"].epoch, undefined);
  assert(saved.windows["alfa-tydzien"].current!.samples.length > 40);
  // Po przyjęciu znaczników zmiana konta już zeruje historię.
  w.account = { "dostawca-alfa": { fingerprint: "odcisk-inny" } };
  await run(w, fresh, 26.5, 26.5, (h) => linear(w, h), next.cursor);
  saved = await savedHistory(dir);
  assertEquals(saved.windows["alfa-tydzien"].epoch, 1);
  assertEquals(saved.windows["alfa-tydzien"].current!.samples.length, 1);
});

Deno.test("limity (L1-9, runda 2): usługa Usage – znacznik konta z adresu i loginu", async () => {
  const dir = await Deno.makeTempDir();
  const withFile = USAGE_ONLY.replace(
    'login = "przyklad.usage.login"\nhaslo = "przyklad.usage.haslo"',
    'plik_logowania = "/atrapa/logowanie.json"',
  );
  const w = world();
  let username = "uzytkownik-1";
  const src = source(w, {
    dataDir: dir,
    config: withFile,
    readLoginFile: () =>
      Promise.resolve(JSON.stringify({ username, password: "haslo-z-pliku" })),
  });
  await run(w, src, 0, 2, (h) => {
    w.usage.alfa = { weekly: [20 + 0.5 * h, RESET] };
  });
  let saved = await savedHistory(dir);
  assertEquals(saved.windows.tydzien.epoch, undefined);
  assertEquals(saved.windows.tydzien.current!.samples.length, 5);
  // Inny login w tym samym pliku: inne konto usługi – zimny start.
  username = "uzytkownik-2";
  await run(w, src, 2.5, 2.5, (h) => {
    w.usage.alfa = { weekly: [20 + 0.5 * h, RESET] };
  });
  saved = await savedHistory(dir);
  assertEquals(saved.windows.tydzien.epoch, 1);
  assertEquals(saved.windows.tydzien.current!.samples.length, 1);
  const raw = JSON.stringify(saved);
  assert(!raw.includes("uzytkownik"));
  assert(!raw.includes("haslo"));
  // Ten sam znacznik dla tych samych danych, inny dla innych (unit).
  const snap = {
    version: 1,
    meters: [{
      id: "alfa",
      updatedAt: new Date(T0).toISOString(),
      windows: [{ label: "weekly", usedPercent: 1, resetsAt: null }],
    }],
  };
  assertEquals(
    parseUsageSnapshot("u", snap, T0, accountTag("usage", ["x", "y"]))
      .readings[0].account,
    accountTag("usage", ["x", "y"]),
  );
  assert(accountTag("usage", ["x", "y"]) !== accountTag("cache", ["x", "y"]));
});

Deno.test("limity: restart demona – historia i deduplikacja przetrwają", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const a = source(w, { dataDir: dir });
  const before = await run(w, a, 0, 26, (h) => linear(w, h));
  assertEquals(before.items.flat().map(win), ["alfa-tydzien"]);
  // Nowa instancja (nowy proces) z tym samym katalogiem danych i kursorem.
  const b = source(w, { dataDir: dir });
  const again = await run(w, b, 26.5, 33, (h) => linear(w, h), before.cursor);
  assertEquals(
    again.items.flat(),
    [],
    "ta sama nadwyżka nie budzi ponownie po restarcie",
  );
  assertStringIncludes(await report(b), "NADWYŻKA");
  // Po zmianie resetu historia zaczyna nowy odcinek.
  w.now += HOUR / 2;
  w.cache["dostawca-alfa"] = { weekly: [1, RESET + 168 * HOUR] };
  w.usage.alfa = { weekly: [1, RESET + 168 * HOUR] };
  const reset = await b.poll(again.cursor);
  assertEquals(reset.items, [], "po resecie zimny start");
  assertStringIncludes(await report(b), "za krótka historia");
});

Deno.test("limity (L1-1): ponowna ocena tuż przed wysyłką wycofuje nieaktualny sygnał", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, { dataDir: dir });
  const { items } = await run(w, src, 0, 24, (h) => linear(w, h));
  const check = items.flat()[0].check!;
  assertEquals(await src.revalidate(check), null, "nic się nie zmieniło");
  const saved = await savedHistory(dir);
  // Zużycie skoczyło: brak nadwyżki, sygnał wycofany.
  w.now += 10 * MIN;
  w.cache["dostawca-alfa"] = { weekly: [100, RESET] };
  w.usage.alfa = { weekly: [100, RESET] };
  assertStringIncludes(
    (await src.revalidate(check))!,
    "okno alfa-tydzien nie ma już nadwyżki",
  );
  // Usługa i cache milkną: limit nieznany – też wycofanie.
  w.now += 30 * MIN;
  w.usageDown = true;
  w.cacheAt = () => w.now - HOUR;
  assertStringIncludes((await src.revalidate(check))!, "dane nieświeże");
  // Ponowna ocena nie zapisuje historii.
  assertEquals(await savedHistory(dir), saved);
  // Budżet niższy niż zgłoszony albo inny reset.
  const parsed = JSON.parse(check);
  w.usageDown = false;
  w.cacheAt = () => w.now;
  linear(w, 24.5);
  assertStringIncludes(
    (await src.revalidate(JSON.stringify({ ...parsed, budget: 90, raw: 90 })))!,
    "spadł z 90",
  );
  // Spadek mniejszy niż `zmiana` (5 pp) nie wycofuje.
  assertEquals(
    await src.revalidate(
      JSON.stringify({
        ...parsed,
        budget: parsed.budget + 4,
        raw: parsed.raw + 4,
      }),
    ),
    null,
  );
  assertStringIncludes(
    (await src.revalidate(
      JSON.stringify({ ...parsed, reset: parsed.reset + HOUR }),
    ))!,
    "zmienił się termin resetu",
  );
  assertStringIncludes(
    (await src.revalidate(JSON.stringify({ ...parsed, identity: "x" })))!,
    "zmieniło się źródło okna",
  );
  assertEquals(await src.revalidate("{"), "nieczytelne dane sygnału");
});

Deno.test("limity (L1-1, runda 2): ponowna ocena porównuje zakresy i prace; różnica wycofuje", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, { dataDir: dir });
  const { items } = await run(w, src, 0, 24, (h) => linear(w, h));
  const check = items.flat()[0].check!;
  assertEquals(await src.revalidate(check), null, "nic się nie zmieniło");
  const changed = (from: string, to: string) =>
    source(w, { dataDir: dir, config: CONFIG.replace(from, to) });
  // Inne prace zakresu po zgłoszeniu (konfiguracja zmieniona przed wysyłką).
  assertEquals(
    await changed(
      'prace = ["weryfikacja", "testy"]',
      'prace = ["implementacja"]',
    ).revalidate(check),
    "zmieniły się zakresy lub prace okna alfa-tydzien",
  );
  // Inne modele albo hosty – też.
  assertEquals(
    await changed('modele = "Model Alfa (wszystkie warianty)"', 'modele = "X"')
      .revalidate(check),
    "zmieniły się zakresy lub prace okna alfa-tydzien",
  );
  // Dodany zakres na tym samym oknie budżetu.
  assertEquals(
    await source(w, {
      dataDir: dir,
      config:
        `${CONFIG}\n[[pula]]\nnazwa = "delta"\nmodele = "Model Delta"\nhosty = ["host-a"]\nprace = ["dokumentacja"]\nbudzet = "alfa-tydzien"\n`,
    }).revalidate(check),
    "zmieniły się zakresy lub prace okna alfa-tydzien",
  );
  // Kolejność prac i hostów w pliku nie ma znaczenia.
  assertEquals(
    await changed(
      'hosty = ["host-a", "host-b"]\nprace = ["weryfikacja", "testy"]',
      'hosty = ["host-b", "host-a"]\nprace = ["testy", "weryfikacja"]',
    ).revalidate(check),
    null,
  );
  // Dostawa sprzed tej kontroli (bez opisu zakresów) – wycofana.
  const { detail: _, ...legacy } = JSON.parse(check);
  assertEquals(
    await src.revalidate(JSON.stringify(legacy)),
    "zmieniły się zakresy lub prace okna alfa-tydzien",
  );
});

/** Jedno okno z cache, krótka historia i odstęp 6 h (scenariusz L1-10). */
const SPACING = `
typ = "limity"
historia = "1h"
min_probek = 3
luka = "1h"
horyzont = "200h"
bufor = 10
prog = 15
odstep = "6h"
waznosc = "2h"
swiezosc = "20m"
ciaglosc = "1h"

[[kolektor]]
nazwa = "host-a"
typ = "cache"
katalog = "/atrapa/cache"

[[okno]]
nazwa = "tydzien"
pomiary = ["host-a:dostawca-alfa/weekly"]

[[pula]]
nazwa = "alfa"
modele = "Model Alfa"
hosty = ["host-a"]
prace = ["testy"]
budzet = "tydzien"
`;

Deno.test("limity (L1-10, runda 2): odstęp to twardy limit, także przy nowym resecie", async () => {
  const w = world();
  const src = source(w, { config: SPACING });
  const first = T0 + 75 * MIN;
  const next = first + 168 * HOUR;
  const set = (h: number) => {
    const now = T0 + h * HOUR;
    w.cache = {
      "dostawca-alfa": {
        weekly: now < first
          ? [10 + 0.1 * h, first]
          : [1 + 0.1 * (h - 1.25), next],
      },
    };
  };
  const { items, cursor } = await run(w, src, 0, 1, set, null, 0.25);
  assertEquals(items.flat().map(win), ["tydzien"], "sygnał przed resetem");
  const signalled = T0 + items.findIndex((x) => x.length) * 0.25 * HOUR;
  // Reset 15 min po sygnale; po nim godzina historii wystarcza do nadwyżki,
  // ale przed upływem 6 h od sygnału nie ma drugiego.
  assertEquals(first - signalled <= 15 * MIN, true);
  const during = await run(w, src, 1.25, 6.75, set, cursor, 0.25);
  assertEquals(during.items.flat(), [], "przed upływem odstępu – cisza");
  assertStringIncludes(await report(src), "tydzien [budzet, nadwyżka]");
  // Po odstępie – zwykły sygnał dla nowego resetu.
  const after = await run(w, src, 7, 7.5, set, during.cursor, 0.25);
  assertEquals(after.items.flat().map(win), ["tydzien"]);
});

Deno.test("limity: próba na sucho nie zapisuje historii", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  linear(w, 0);
  const dry = await source(w, { dataDir: dir }).dryRun();
  assertEquals(dry.items, []);
  assert(
    dry.lines.some((l) => l.includes("za krótka historia (0 h, 1 próbek")),
  );
  assertEquals([...Deno.readDirSync(dir)].length, 0);
});

Deno.test("limity: pula z błędem źródła ma limit NIEZNANY, nie wyczerpany i bez sugestii", async () => {
  const w = world();
  const src = source(w);
  const { items } = await run(w, src, 0, 26, (h) => {
    linear(w, h);
    // Źródło pchające przestało się logować: stare dane z flagą i błędem.
    w.usageStale = true;
    w.cacheAt = () => T0;
  });
  assertEquals(items.flat(), []);
  const text = await report(src);
  assertStringIncludes(
    text,
    "alfa (subskrypcja; host-a, host-b; budżet alfa-tydzien): LIMIT NIEZNANY",
  );
  assertStringIncludes(text, "źródło nie ma danych logowania do dostawcy");
  assert(!text.includes("budżet alfa-tydzien): WYCZERPANE"));
});

/** U-1: tylko usługa zużycia, okno tygodniowe i krótkie jednego miernika. */
const USAGE_ONLY = `${PARAMS}
[[kolektor]]
nazwa = "uslugi"
typ = "usage"
adres = "https://usage.example.test/v1/usage"
login = "przyklad.usage.login"
haslo = "przyklad.usage.haslo"
[[okno]]
nazwa = "tydzien"
pomiary = ["uslugi:alfa/weekly"]
[[okno]]
nazwa = "krotkie"
pomiary = ["uslugi:alfa/5h"]
[[pula]]
nazwa = "alfa"
modele = "Model Alfa"
hosty = ["host-a"]
prace = ["testy"]
budzet = "tydzien"
ograniczenia = ["krotkie"]
`;

Deno.test("limity (U-1): nieaktualny miernik z błędem i minionym resetem – LIMIT NIEZNANY, bez próbek", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, { dataDir: dir, config: USAGE_ONLY });
  let stale = true;
  w.respond = () =>
    Response.json({
      version: 1,
      meters: [{
        id: "alfa",
        stale,
        error: stale ? "credentials_missing" : null,
        updatedAt: new Date(stale ? w.now - 24 * HOUR : w.now).toISOString(),
        windows: [
          {
            label: "weekly",
            usedPercent: 20,
            resetsAt: new Date(T0 + 3 * 24 * HOUR).toISOString(),
          },
          {
            label: "5h",
            usedPercent: 10,
            resetsAt: new Date(w.now - HOUR).toISOString(),
          },
        ],
      }],
    });
  const { items } = await run(w, src, 0, 3, () => {});
  assertEquals(items.flat(), []);
  const text = await report(src);
  assertStringIncludes(
    text,
    "alfa (subskrypcja; host-a; budżet tydzien, ograniczenia krotkie): LIMIT NIEZNANY",
  );
  assertStringIncludes(text, "źródło nie ma danych logowania do dostawcy");
  assertStringIncludes(text, "tydzien [budzet, limit nieznany]");
  assertStringIncludes(text, "krotkie [ograniczenie, limit nieznany]");
  assertStringIncludes(
    text,
    "kolektor uslugi (usage): PROBLEM (odpowiada, dane nieświeże); odczyt udany",
  );
  assertStringIncludes(text, "najnowszy wiarygodny pomiar — (brak)");
  assertStringIncludes(text, "pomiar 1440 min temu");
  let saved = await savedHistory(dir);
  assertEquals(saved.windows.tydzien.current, undefined);
  assertEquals(saved.windows.krotkie.current, undefined);

  // Świeży miernik, ale krótkie okno z resetem w przeszłości: to okno nadal
  // nieznane i bez próbek, tygodniowe zbiera historię.
  stale = false;
  await run(w, src, 3.5, 4, () => {});
  const fresh = await report(src);
  assertStringIncludes(fresh, "krotkie [ograniczenie, limit nieznany]");
  assertStringIncludes(fresh, "termin resetu w przeszłości");
  saved = await savedHistory(dir);
  assertEquals(saved.windows.tydzien.current?.samples.length, 2);
  assertEquals(saved.windows.krotkie.current, undefined);
});

Deno.test("limity (L1-2): błąd źródła i odpowiedź usługi nie trafiają do historii ani statusu", async () => {
  const dir = await Deno.makeTempDir();
  const w = world();
  const src = source(w, { dataDir: dir, config: USAGE_ONLY });
  const secret = "haslo-Z-odpowiedzi-123";
  w.respond = () =>
    Response.json({
      version: 1,
      meters: [{
        id: "alfa",
        stale: true,
        error: `login failed for ${secret}`,
        updatedAt: new Date(w.now).toISOString(),
        windows: [{ label: "weekly", usedPercent: 20, resetsAt: null }],
      }],
    });
  await src.poll(null);
  const first = JSON.stringify(await savedHistory(dir));
  assertStringIncludes(first, "błąd źródła (nieznany kod)");
  w.now += HOUR;
  w.respond = () => new Response(`{"error": "${secret}"`, { status: 200 });
  await src.poll(null);
  w.now += HOUR;
  w.respond = () => new Response(secret, { status: 500 });
  await src.poll(null);
  const text = await report(src);
  assertStringIncludes(text, "błąd: HTTP 500");
  const file = JSON.stringify(await savedHistory(dir));
  assert(
    ![text, first, file].some((t) => t.includes(secret)),
    "sekret z odpowiedzi w statusie albo historii",
  );
});

Deno.test("limity: dane logowania z pliku, który już leży na maszynie", async () => {
  const withFile = CONFIG.replace(
    'login = "przyklad.usage.login"\nhaslo = "przyklad.usage.haslo"',
    'plik_logowania = "/atrapa/logowanie.json"',
  );
  const w = world();
  let login = JSON.stringify({
    url: "https://usage.example.test",
    username: "uzytkownik",
    password: "haslo-z-pliku",
  });
  const paths: string[] = [];
  const src = source(w, {
    config: withFile,
    readLoginFile: (path) => {
      paths.push(path);
      return Promise.resolve(login);
    },
  });
  linear(w, 0);
  await src.poll(null);
  assertEquals(paths, ["/atrapa/logowanie.json"]);
  assertEquals(w.auth, `Basic ${btoa("uzytkownik:haslo-z-pliku")}`);
  assertStringIncludes(await report(src), "kolektor uslugi (usage): zdrowy");
  login = JSON.stringify({ username: "uzytkownik" });
  w.now += HOUR;
  await src.poll(null);
  assertStringIncludes(
    await report(src),
    "błąd: plik logowania bez pól username i password",
  );
  login = "{haslo-z-pliku";
  w.now += HOUR;
  await src.poll(null);
  const text = await report(src);
  assertStringIncludes(text, "błąd: plik logowania nieczytelny");
  assert(!text.includes("haslo-z-pliku"));
});

// ---------------------------------------------------------------- okna ciszy

/** Cotygodniowe okno w UTC: dzień (0 = niedziela) i godzina początku i końca. */
const pause = (
  fromDay: number,
  fromH: number,
  toDay: number,
  toH: number,
): PauseWindow => ({
  zone: "UTC",
  from: { day: fromDay, minute: fromH * 60 },
  to: { day: toDay, minute: toH * 60 },
});

/** T0 to poniedziałek (1); RESET to środa (3) 12:00 UTC. */
const MON = 1, TUE = 2, WED = 3;

/**
 * Odcinek co pół godziny do `toH`: zużycie rośnie 0,5 pp/h tylko poza
 * ciszą w poniedziałek 06:00–12:00 (w ciszy nikt nie pracuje).
 */
const pausedHistory = (toH: number) => ({
  reset: RESET,
  samples: Array.from({ length: toH * 2 + 1 }, (_, i): Sample => {
    const h = i / 2;
    const active = h - Math.min(Math.max(h - 6, 0), 6);
    return [T0 + i * HOUR / 2, 20 + 0.5 * active];
  }),
});

const withPauses = (pauses: PauseWindow[], extra = "") => {
  const c = config(CONFIG.replace(PARAMS, PARAMS + extra));
  c.params.pauses = pauses;
  return c.params;
};

Deno.test("limity konfig: min_czas_uzyteczny – domyślnie 2 h, ustawialny", () => {
  assertEquals(config().params.minUsefulMs, 2 * HOUR);
  assertEquals(
    config(CONFIG.replace(PARAMS, PARAMS + 'min_czas_uzyteczny = "3h"\n'))
      .params.minUsefulMs,
    3 * HOUR,
  );
  rejects(
    CONFIG.replace(PARAMS, PARAMS + "min_czas_uzyteczny = 3\n"),
    "min_czas_uzyteczny",
  );
});

Deno.test("limity prognoza (cisza): tempo z historii obejmującej ciszę liczone za czas poza nią", () => {
  // 30 h historii, z tego 24 h poza ciszą (wymagana historia to 24 h czasu
  // poza ciszą, nie kalendarzowo).
  const at = T0 + 30 * HOUR;
  const hist = pausedHistory(30);
  const used = hist.samples.at(-1)![1]; // 24 h pracy × 0,5 = 32%
  assertEquals(used, 32);
  const m = (p: ReturnType<typeof withPauses>) =>
    combine([reading(used, RESET, at)], at, p);
  const plain = config().params;
  const before = forecast(hist, [], m(plain), at, plain);
  const quiet = withPauses([pause(MON, 6, MON, 12)]);
  const after = forecast(hist, [], m(quiet), at, quiet);
  // Bez okien: 12 pp na 30 h; z oknem: 12 pp na 24 h czasu poza ciszą.
  assertEquals(before.ratePerDay, Math.round(96 * plain.margin) / 10);
  assertEquals(after.ratePerDay, Math.round(120 * quiet.margin) / 10);
  // Ta sama historia ucięta do 24 h ma tylko 18 h poza ciszą: za krótka.
  const short = pausedHistory(24);
  const early = T0 + 24 * HOUR;
  const tooShort = forecast(
    short,
    [],
    combine([reading(29, RESET, early)], early, quiet),
    early,
    quiet,
  );
  assertEquals(tooShort.ok, false);
  assertStringIncludes(tooShort.reason!, "za krótka historia poza ciszą (18 h");
  // Bez okien prognoza nie zna czasu użytecznego ani ciszy.
  assertEquals(before.usefulMs, undefined);
  assertEquals(before.pauseStart, undefined);
  // Do resetu nie ma już ciszy: czas użyteczny = cały czas do resetu.
  assertEquals(after.usefulMs, 30 * HOUR);
  assertEquals(after.pauseStart, undefined);
});

Deno.test("limity prognoza (cisza): projekcja tylko za czas poza ciszą; twardy stop", () => {
  const at = T0 + 24 * HOUR;
  const hist = history(24);
  const m = combine([reading(32, RESET, at)], at, config().params);
  const plain = config().params;
  const before = forecast(hist, [], m, at, plain);
  // Wtorek 06:00–18:00: 12 h ciszy przed resetem w środę 12:00.
  const quiet = withPauses([pause(TUE, 6, TUE, 18)]);
  const after = forecast(hist, [], m, at, quiet);
  assertEquals(after.ratePerDay, before.ratePerDay);
  const perDay = 12 * plain.margin;
  assert(Math.abs(before.projected! - (32 + perDay * 36 / 24)) < 0.11);
  assert(Math.abs(after.projected! - (32 + perDay * 24 / 24)) < 0.11);
  assertEquals(after.usefulMs, 24 * HOUR);
  assertEquals(after.pauseStart, T0 + 30 * HOUR);
});

Deno.test("limity prognoza (cisza): reset w trakcie ciszy i tuż po niej, minimum czasu użytecznego", () => {
  const hist = history(30);
  const f = (now: number, pauses: PauseWindow[], extra = "") => {
    const p = withPauses(pauses, extra);
    const used = hist.samples.at(-1)![1];
    return forecast(
      hist,
      [],
      combine([reading(used, RESET, now)], now, p),
      now,
      p,
    );
  };
  // Reset (środa 12:00) w trakcie ciszy wtorek 06:00 → środa 18:00:
  // o 05:00 we wtorek zostaje 1 h pracy.
  const during = f(T0 + 29 * HOUR, [pause(TUE, 6, WED, 18)]);
  assertEquals(during.ok, false);
  assertEquals(during.usefulMs, HOUR);
  assertEquals(during.pauseStart, T0 + 30 * HOUR);
  assertStringIncludes(
    during.reason ?? "",
    "za mało czasu poza ciszą do resetu (1 h; potrzeba 2 h)",
  );
  // Reset tuż po ciszy (koniec środa 11:00): 1 h przed ciszą + 1 h po niej.
  const justAfter = f(T0 + 29 * HOUR, [pause(TUE, 6, WED, 11)]);
  assertEquals(justAfter.usefulMs, 2 * HOUR);
  assertEquals(justAfter.pauseStart, T0 + 30 * HOUR);
  assertEquals(justAfter.ok, true, "2 h to dokładnie minimum");
  const short = f(T0 + 29.5 * HOUR, [pause(TUE, 6, WED, 11)]);
  assertEquals(short.ok, false);
  // Niższe minimum z konfiguracji dopuszcza krótszy czas.
  const lower = f(
    T0 + 29.5 * HOUR,
    [pause(TUE, 6, WED, 11)],
    'min_czas_uzyteczny = "1h"\n',
  );
  assertEquals(lower.usefulMs, 1.5 * HOUR);
  assertEquals(lower.ok, true);
});

/** Odcinek co pół godziny od T0 do `toH`, zużycie z funkcji godziny. */
const segment = (reset: number, toH: number, used: (h: number) => number) => ({
  reset,
  samples: Array.from(
    { length: toH * 2 + 1 },
    (_, i): Sample => [T0 + i * HOUR / 2, used(i / 2)],
  ),
});

Deno.test("limity prognoza (cisza, C1-5): historia w całości w ciszy nie daje tempa ani sygnału", () => {
  // 26 h historii (pn 00:00 → wt 02:00) w całości w ciszy, stałe 20%;
  // zaraz po oknie 4 h do resetu.
  const now = T0 + 26 * HOUR;
  const reset = now + 4 * HOUR;
  const seg = segment(reset, 26, () => 20);
  const p = withPauses([pause(MON, 0, TUE, 2)]);
  const f = forecast(
    seg,
    [],
    combine([reading(20, reset, now)], now, p),
    now,
    p,
  );
  assertEquals(f.ok, false);
  assertStringIncludes(f.reason!, "za krótka historia poza ciszą (0 h");
  // Część historii poza ciszą, ale za mało (12 h z 26 h): też za krótka.
  const half = withPauses([pause(MON, 0, MON, 14)]);
  const g = forecast(
    seg,
    [],
    combine([reading(20, reset, now)], now, half),
    now,
    half,
  );
  assertEquals(g.ok, false);
  assertStringIncludes(g.reason!, "za krótka historia poza ciszą (12 h");
  // Kontrola: bez okien ta sama historia daje sygnał.
  const plain = config().params;
  assert(
    forecast(
      seg,
      [],
      combine([reading(20, reset, now)], now, plain),
      now,
      plain,
    )
      .ok,
  );
});

Deno.test("limity prognoza (cisza, C1-9): bez okien rachunek jak w bazie (pomiar tuż po resecie w tolerancji zegara)", () => {
  // Zegar 12:00, próbka i pomiar z 12:03 (w tolerancji zegara źródła),
  // reset 12:01: ujemny czas do resetu obniża prognozę, jak w bazie.
  const now = T0 + 26 * HOUR;
  const at = now + 3 * MIN;
  const reset = now + MIN;
  const seg = segment(reset, 26, (h) => 62.01 + 0.5 * h - 0.025);
  seg.samples[seg.samples.length - 1][0] = at;
  const used = seg.samples.at(-1)![1];
  for (const pauses of [undefined, []]) {
    const p = config().params;
    if (pauses) p.pauses = pauses;
    const f = forecast(
      seg,
      [],
      combine([reading(used, reset, at)], now, p),
      now,
      p,
    );
    assert(f.reserveRaw! > p.threshold, String(f.reserveRaw));
    assert(f.reserveRaw! - (100 - p.buffer - used) > 0.01);
    assertEquals(f.ok, true, f.reason);
  }
});

Deno.test("limity prognoza (cisza, C1-6): odległy reset nie liczy granic okien do resetu", () => {
  const now = T0 + 26 * HOUR;
  const reset = Date.parse("9999-01-01T00:00:00Z");
  const seg = segment(reset, 26, (h) => 20 + 0.5 * h);
  const p = withPauses([pause(TUE, 6, TUE, 18), pause(5, 18, 6, 20)]);
  const started = performance.now();
  const f = forecast(
    seg,
    [],
    combine([reading(seg.samples.at(-1)![1], reset, now)], now, p),
    now,
    p,
  );
  const took = performance.now() - started;
  assertEquals(f.ok, false);
  assertStringIncludes(f.reason!, "reset za");
  assertEquals(f.usefulMs, undefined);
  assert(took < 300, `${Math.round(took)} ms`);
});

Deno.test("limity prognoza (C2-2): reset poza horyzontem przy oknach ciszy – bez prognozy i rezerwy liczonych z ciszą", () => {
  const now = T0 + 26 * HOUR;
  const reset = now + 74 * HOUR;
  const seg = segment(reset, 26, (h) => 20 + 0.5 * h);
  const run = (p: ReturnType<typeof withPauses>) =>
    forecast(
      seg,
      [],
      combine([reading(seg.samples.at(-1)![1], reset, now)], now, p),
      now,
      p,
    );
  const f = run(withPauses([pause(TUE, 6, TUE, 18), pause(5, 18, 6, 20)]));
  assertEquals(f.ok, false);
  assertStringIncludes(f.reason!, "reset za 74 h");
  assertEquals(f.projected, undefined);
  assertEquals(f.reserve, undefined);
  assertEquals(f.reserveRaw, undefined);
  // Bez okien ciszy rachunek jak dotąd (cisza nie zawyża prognozy).
  const plain = run(config().params);
  assert(plain.projected !== undefined && plain.reserve !== undefined);
});

Deno.test("limity konfig (C1-6, runda 2): horyzont najwyżej rok – obliczenia okien do resetu ograniczone", () => {
  rejects(
    CONFIG.replace('horyzont = "48h"', 'horyzont = "999999d"'),
    "horyzont: najwyżej",
  );
  rejects(
    CONFIG.replace('horyzont = "48h"', 'horyzont = "367d"'),
    "horyzont: najwyżej",
  );
  const p = withPauses(
    [pause(TUE, 6, TUE, 18), pause(5, 18, 6, 20)],
  );
  const q = config(CONFIG.replace('horyzont = "48h"', 'horyzont = "366d"'))
    .params;
  assertEquals(q.horizonMs, 366 * 24 * HOUR);
  // Najdalszy reset w dozwolonym horyzoncie: obliczenia krótkie.
  q.pauses = p.pauses;
  const now = T0 + 26 * HOUR;
  const reset = now + 365 * 24 * HOUR;
  const seg = segment(reset, 26, (h) => 20 + 0.01 * h);
  const started = performance.now();
  const f = forecast(
    seg,
    [],
    combine([reading(seg.samples.at(-1)![1], reset, now)], now, q),
    now,
    q,
  );
  const took = performance.now() - started;
  assert(f.usefulMs !== undefined, f.reason);
  assert(took < 300, `${Math.round(took)} ms`);
});

Deno.test("limity (cisza): w oknie żadnych sygnałów, po oknie sygnał z czasem użytecznym i twardym stopem", async () => {
  const w = world();
  // Poniedziałek 23:00 → wtorek 02:00 oraz wtorek 20:00 → środa 02:00.
  const src = source(w, {
    pauses: [pause(MON, 23, TUE, 2), pause(TUE, 20, WED, 2)],
  });
  const { items } = await run(w, src, 0, 34, (h) => linear(w, h));
  const first = items.findIndex((list) => list.length > 0);
  // Bez okien sygnał przyszedłby po dobie (24:00); historia musi mieć 24 h
  // poza ciszą, a 3 h nocnej ciszy jej nie liczą: pierwszy sygnał o 27:00.
  assertEquals(first, 54, "pierwszy sygnał po 24 h historii poza ciszą");
  const alfa = items[first][0];
  assertEquals(win(alfa), "alfa-tydzien");
  assertEquals(
    alfa.fields.czas_uzyteczny,
    "27 h do resetu (bez okien ciszy)",
  );
  assertStringIncludes(
    alfa.fields.cisza_od,
    "– twardy stop: nie zaczynaj pracy, która nie skończy się przed nią",
  );
  // C1-4: w gotowej wiadomości (formatter skraca długie pola) zostaje i czas
  // użyteczny, i początek ciszy z twardym stopem.
  const text = formatMessage({
    watchId: "limity",
    deliveryId: "d1",
    instruction: "",
    matches: [{ item: alfa, verdicts: [] }],
    notes: [],
  });
  assertStringIncludes(
    text,
    "czas_uzyteczny: «27 h do resetu (bez okien ciszy)»",
  );
  const stop = formatLocal(T0 + 44 * HOUR, "UTC");
  assertStringIncludes(
    text,
    `cisza_od: «${stop} – twardy stop: nie zaczynaj pracy, która nie skończy się przed nią»`,
  );
  assertStringIncludes(
    await report(src),
    // Raport z 34 h: 26 h do resetu minus 6 h ciszy przed nim.
    `poza ciszą do resetu 20 h (cisza od ${iso(T0 + 44 * HOUR)})`,
  );
});

Deno.test("limity (cisza): bez okien i z pustą listą treść sygnału jak dawniej", async () => {
  for (const pauses of [undefined, []]) {
    const w = world();
    const src = source(w, { pauses });
    const { items } = await run(w, src, 0, 24, (h) => linear(w, h));
    const alfa = items[48][0];
    assert(!alfa.fields.okno.includes("cisz"));
    assertEquals(alfa.fields.czas_uzyteczny, undefined);
    assertEquals(alfa.fields.cisza_od, undefined);
    assert(alfa.fields.okno.endsWith("ponad bufor 10 pp"));
    assert(!(await report(src)).includes("cisz"));
  }
});

Deno.test("limity (runda 4): wycofanie z wersją oznacza tylko zgłoszenie tej wersji; bez wersji – po treści", () => {
  const src = new LimitsSource(config(), { secret: () => Promise.reject() });
  const sig = {
    identity: "tozsamosc-1",
    at: 1000,
    reset: 5000,
    budget: 30,
    scopes: ["alfa"],
    epoch: 0,
    detail: "[]",
  };
  const check = JSON.stringify({
    window: "tydzien",
    identity: sig.identity,
    reset: sig.reset,
    budget: sig.budget,
    scopes: sig.scopes,
    epoch: 0,
    detail: sig.detail,
  });
  const cursor = (version?: number) => ({
    signals: {
      tydzien: { ...sig, ...(version !== undefined ? { version } : {}) },
    },
  });
  type C = { signals: Record<string, { withdrawn?: true }> };
  const of = (c: unknown) => (c as C).signals.tydzien.withdrawn;
  // Nowsza wersja o tej samej treści zostaje.
  assertEquals(of(src.withdraw(cursor(2000), check, 1000)), undefined);
  assertEquals(of(src.withdraw(cursor(1000), check, 1000)), true);
  // Dostawa sprzed wersjonowania (bez wersji): dopasowanie po treści.
  assertEquals(of(src.withdraw(cursor(), check)), true);
  assertEquals(
    of(src.withdraw(cursor(), check.replace('"budget":30', '"budget":31'))),
    undefined,
  );
});
