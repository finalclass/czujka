import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  AWAITS_ANSWER_MS,
  backoff,
  BATCH_CHARS,
  Daemon,
  deliveryId,
  ITEM_LIMIT,
  ROUNDS,
} from "./daemon.ts";
import { REST_CHARS, WAKE_CHARS, WAKE_LIMIT } from "./message.ts";
import { flotaSecrets } from "./secrets.ts";
import { type Delivery, type State, StateStore } from "./state.ts";
import {
  fakeConfigScript,
  FakeForgejo,
  FakeImap,
  mail,
  sabbathWatch,
  script,
  t3Cli,
} from "./testing/fakes.ts";
import { AwaitsAnswerError, t3Waker, type Waker } from "./wake.ts";
import type { Deps } from "./config.ts";
import { type Quiet, sunsetUtc } from "./czas.ts";

const PASSWORD = "haslo-aplikacji-xyz";

const FILE = (name: string, thread: string, filters = "") => `
[[czujka]]
nazwa = "${name}"
watek = "${thread}"
co = "1m"
wiadomosc = "Sprawdź nowe maile."

[czujka.zrodlo]
typ = "poczta"
konto = "przyklad.mail"
${filters}
`;

const JEV = `
[[czujka.filtr]]
typ = "slowa"
temat = ["ogłoszenia"]

[[czujka.filtr]]
typ = "jev"
kryteria = "Czy to ogłoszenia?"
`;

interface Env {
  dir: string;
  bots: string;
  server: FakeImap;
  woken: { thread: string; text: string; environment?: string }[];
  logs: string[];
  clock: { now: number };
  wakeFails: { value: boolean };
  jev: { status: number; score?: number };
  saveFails: { value: boolean };
  gate: { wait?: Promise<void>; reached?: () => void };
  daemon: () => Promise<Daemon>;
  /** Atrapa Zulipa: wiadomości kanału „kanal-testowy” (id rosnąco). */
  zulip: { id: number; subject: string }[];
  /** Atrapa Zulipa chwilowo niedostępna (503). */
  zulipDown: { value: boolean };
  forgejo: FakeForgejo;
  /** Własne budzenie (np. prawdziwy t3Waker na skryptach-atrapach). */
  wake?: Waker;
  /** Wywoływane przy każdym odczycie zegara przez źródła (np. przesuwa czas). */
  sourceNow?: () => void;
}

const ZULIP_KEY = "klucz-zulip-tajny-123";
const GIT_TOKEN = "token-git-tajny-123";

/** Odpowiedź atrapy `GET /api/v1/messages` (kotwica, strony w przód i wstecz). */
function zulipReply(env: Env, url: URL): Response {
  const anchor = url.searchParams.get("anchor") === "newest"
    ? Number.MAX_SAFE_INTEGER
    : Number(url.searchParams.get("anchor"));
  const before = Number(url.searchParams.get("num_before"));
  const after = Number(url.searchParams.get("num_after"));
  const older = env.zulip.filter((m) => m.id < anchor);
  const newer = env.zulip.filter((m) => m.id > anchor);
  const page = [
    ...(before ? older.slice(-before) : []),
    ...newer.slice(0, after),
  ];
  return Response.json({
    result: "success",
    found_newest: newer.length <= after,
    found_oldest: older.length <= before,
    messages: page.map((m) => ({
      id: m.id,
      type: "stream",
      display_recipient: "kanal-testowy",
      subject: m.subject,
      sender_id: 7,
      sender_email: "osoba@example.com",
      sender_full_name: "Osoba",
      content: "treść",
      timestamp: env.clock.now / 1000,
    })),
  });
}

class FlakyStore extends StateStore {
  constructor(dir: string, private readonly fails: { value: boolean }) {
    super(dir, () => {});
  }
  override save(state: State): Promise<void> {
    if (this.fails.value) return Promise.reject(new Error("dysk pełny"));
    return super.save(state);
  }
}

async function setup(): Promise<Env> {
  const dir = await Deno.makeTempDir();
  const bots = `${dir}/boty`;
  await Deno.mkdir(`${bots}/alfa`, { recursive: true });
  await Deno.mkdir(`${bots}/beta`, { recursive: true });
  const configTs = await fakeConfigScript(dir, {
    "przyklad.mail.user": "user@example.com",
    "przyklad.mail.app_password": PASSWORD,
    "przyklad.mail.imap_host": "imap.example.com",
    "przyklad.mail.imap_port": "993",
    "fc.jev.api_key": "klucz-jev-abc",
    "przyklad.zulip.site": "https://czat.example.com",
    "przyklad.zulip.email": "bot@example.com",
    "przyklad.zulip.api_key": ZULIP_KEY,
    "przyklad.git.url": "https://git.example.com",
    "przyklad.git.token": GIT_TOKEN,
  });
  const server = new FakeImap();
  const clock = { now: 1_000_000 };
  const env: Env = {
    dir,
    bots,
    server,
    woken: [],
    logs: [],
    clock,
    wakeFails: { value: false },
    jev: { status: 200 },
    saveFails: { value: false },
    gate: {},
    zulip: [],
    zulipDown: { value: false },
    forgejo: new FakeForgejo(clock),
    daemon: async () => {
      const deps: Deps = {
        secret: flotaSecrets(configTs),
        // Jak w `main.ts`: historia limitów obok stanu, przetrwa przeładowanie.
        dataDir: `${dir}/dane`,
        connect: async () => {
          env.gate.reached?.();
          await env.gate.wait;
          return server.conn();
        },
        sleep: () => Promise.resolve(),
        now: () => {
          env.sourceNow?.();
          return env.clock.now;
        },
        fetch: (input, init) =>
          Promise.resolve(
            new URL(String(input)).hostname === "git.example.com"
              ? env.forgejo.fetch(input, init)
              : new URL(String(input)).hostname === "czat.example.com"
              ? env.zulipDown.value
                ? new Response("", { status: 503 })
                : zulipReply(env, new URL(String(input)))
              : env.jev.status === 200
              ? Response.json({
                answers: { match: { noul: env.jev.score ?? 0.9 } },
              })
              : new Response("", { status: env.jev.status }),
          ),
      };
      const d = new Daemon({
        botsDir: bots,
        store: new FlakyStore(`${dir}/dane`, env.saveFails),
        wake: (thread, text, environment) => {
          if (env.wake) return env.wake(thread, text, environment);
          if (env.wakeFails.value) {
            return Promise.reject(new Error("serwer T3 nie działa"));
          }
          env.woken.push({
            thread,
            text,
            ...(environment ? { environment } : {}),
          });
          return Promise.resolve();
        },
        deps,
        now: () => env.clock.now,
        log: (line) => env.logs.push(line),
      });
      await d.start();
      return d;
    },
  };
  return env;
}

const later = (env: Env, ms = 61_000) => (env.clock.now += ms);

Deno.test("demon: punkt startowy bez budzenia, potem jedno wybudzenie na przebieg, bez duplikatów", async () => {
  const env = await setup();
  env.server.add(1, mail({ subject: "Stary" }));
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  await d.tick();
  assertEquals(env.woken, []);
  assert(
    env.logs.includes(
      "czujka: alfa/maile → poczta: konto przyklad.mail, folder INBOX; wątek bot-alfa",
    ),
    "log z kontem i wątkiem przy wczytaniu",
  );
  env.server.add(2, mail({ subject: "Pierwszy" }));
  env.server.add(3, mail({ subject: "Drugi" }));
  await d.tick();
  assertEquals(env.woken, [], "jeszcze przed terminem");
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  const { thread, text } = env.woken[0];
  assertEquals(thread, "bot-alfa");
  assert(/^\[czujka\] alfa\/maile\nDostawa: [0-9a-f]{16}\n/.test(text), text);
  assertStringIncludes(
    text,
    "Źródło: poczta: konto przyklad.mail, UIDVALIDITY 100, folder INBOX",
  );
  assertStringIncludes(text, "1. UID 2");
  assertStringIncludes(text, "2. UID 3");
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertEquals(d.state.deliveries, []);
});

Deno.test("demon: restart, gdy t3 nie działa – wybudzenie czeka w stanie i dochodzi raz", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  let d = await env.daemon();
  await d.tick();
  env.server.add(5, mail({ subject: "Nowy" }));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  assertEquals(d.state.deliveries[0].attempts, 1);
  assertStringIncludes(d.state.deliveries[0].error!, "serwer T3 nie działa");

  env.wakeFails.value = false;
  d = await env.daemon(); // nowy proces, ten sam stan
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "UID 5");
  later(env);
  await d.tick();
  assertEquals(
    env.woken.length,
    1,
    "kursor zapisany razem z kolejką: brak powtórki",
  );
});

Deno.test("demon: zmiana UIDVALIDITY budzi bota z uwagą", async () => {
  const env = await setup();
  env.server.add(1, mail({}));
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  await d.tick();
  env.server.uidvalidity = "999";
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "Ciągłość przerwana");
});

Deno.test("demon: Jev niedostępny – bot i tak budzony, z dopiskiem; słowa odsiewają przed modelem", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa", JEV),
  );
  const d = await env.daemon();
  await d.tick();
  env.server.add(1, mail({ subject: "Faktura" }));
  env.server.add(2, mail({ subject: "Ogłoszenia parafialne" }));
  env.jev.status = 503;
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  const text = env.woken[0].text;
  assert(!text.includes("UID 1"));
  assertStringIncludes(text, "UID 2");
  assertStringIncludes(text, "jev: niedostępny (HTTP 503)");
  assertStringIncludes(text, "filtr był niedostępny");
});

Deno.test("demon: przeładowanie, błędny plik wstrzymuje tylko swojego bota, usunięcie czyści stan", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  await Deno.writeTextFile(
    `${env.bots}/beta/czujki.toml`,
    FILE("poczta", "bot-beta"),
  );
  const d = await env.daemon();
  await d.tick();
  const alfaCursor = d.state.watches["alfa/maile"].cursor;
  assert(alfaCursor);

  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    "[[czujka]\nzepsute",
  );
  env.server.add(7, mail({ subject: "Nowy" }));
  later(env);
  await d.tick();
  assertStringIncludes(d.state.files["alfa"], "TOML");
  assertEquals(
    d.state.watches["alfa/maile"].cursor,
    alfaCursor,
    "kursor zostaje",
  );
  assertEquals(env.woken.map((w) => w.thread), ["bot-beta"]);

  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  later(env);
  await d.tick();
  assertEquals(d.state.files, {});
  assertEquals(
    env.woken.map((w) => w.thread),
    ["bot-beta", "bot-alfa"],
    "alfa nadrabia od kursora",
  );

  await Deno.remove(`${env.bots}/beta/czujki.toml`);
  later(env);
  await d.tick();
  assertEquals(Object.keys(d.state.watches), ["alfa/maile"]);
});

Deno.test("demon: błędna cisza jednej czujki wstrzymuje tylko ją, pozostałe z pliku działają (R1-1)", async () => {
  const env = await setup();
  const both = FILE("maile", "bot-alfa") + FILE("noc", "bot-gamma");
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, both);
  const d = await env.daemon();
  await d.tick();
  const nightCursor = d.state.watches["alfa/noc"].cursor;
  assert(nightCursor);

  // Czujka „noc” dostaje ciszę bez końca: błąd tylko tej czujki.
  const endless = FILE("noc", "bot-gamma").replace(
    'co = "1m"',
    'co = "1m"\nstrefa = "Europe/Berlin"',
  ) + `
[czujka.cisza]
godziny = "10:00-12:00"
dni = "sb"
szabat = { szerokosc = 48.0, dlugosc = 10.0 }
`;
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa") + endless,
  );
  env.server.add(7, mail({ subject: "Nowy" }));
  later(env);
  await d.tick();
  assertEquals(d.state.files, {}, "plik nie jest błędny w całości");
  assertEquals(d.watches().map((w) => w.id), ["alfa/maile"]);
  assertEquals(env.woken.map((w) => w.thread), ["bot-alfa"]);
  assertEquals(
    d.state.watches["alfa/noc"].cursor,
    nightCursor,
    "stan wstrzymanej czujki zostaje",
  );
  assert(env.logs.some((l) => l.includes("czujka #2 (noc)")));

  // Po poprawce czujka nadrabia od swojego kursora.
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, both);
  later(env);
  await d.tick();
  assertEquals(env.woken.map((w) => w.thread), ["bot-alfa", "bot-gamma"]);
});

Deno.test("demon: nieznany koniec ciszy liczony raz na kwadrans, nie przy każdym tyknięciu (R1-1)", async () => {
  const env = await setup();
  env.clock.now = Date.parse("2026-12-12T10:30:00Z"); // sobota
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa").replace(
      'co = "1m"',
      'co = "1m"\nstrefa = "Europe/Berlin"\ncisza = { godziny = "10:00-12:00" }',
    ),
  );
  const d = await env.daemon();
  await d.tick();
  // Ustawienia, których koniec ciszy jest nieprzewidywalny (odrzucane przy
  // wczytaniu, tu podstawione wprost), z licznikiem obliczeń.
  let reads = 0;
  const endless: Quiet = {
    zone: "Europe/Berlin",
    activeFrom: 600,
    activeTo: 720,
    days: [6],
    sabbath: { latitude: 48, longitude: 10, marginMinutes: 10 },
  };
  const [watch] = d.watches();
  watch.quiet = new Proxy(endless, {
    get: (target, key) => {
      reads++;
      return Reflect.get(target, key);
    },
  });
  const computed: number[] = [];
  const start = env.clock.now;
  for (let t = 0; t <= 40 * 60_000; t += 5_000) {
    env.clock.now = start + t;
    const before = reads;
    await d.tick();
    if (reads > before) computed.push(t / 60_000);
  }
  // Pierwszy należny przebieg po minucie (co = 1m), potem co 15 min.
  assertEquals(computed, [1, 16, 31], "obliczenie co 15 min");
  assertEquals(
    env.logs.filter((l) => l.includes("bez przewidywalnego końca")).length,
    1,
  );
  assertEquals(env.woken, []);
});

Deno.test("demon: błąd źródła z backoffem; sekrety nie trafiają do logu ani stanu", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  // Serwer odrzuca logowanie i echo hasła w komunikacie byłoby wyciekiem: sprawdzamy redakcję.
  const original = env.server.conn.bind(env.server);
  await d.tick();
  // Mail z hasłem w temacie: wybudzenie zredagowane przed kolejką i przed t3.
  env.server.add(1, mail({ subject: `echo ${PASSWORD}` }));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  assertStringIncludes(d.state.deliveries[0].text, "echo ***");
  env.wakeFails.value = false;
  env.server.conn = () => {
    const c = original();
    return {
      ...c,
      read: () => Promise.reject(new Error(`zerwane przy ${PASSWORD}`)),
    };
  };
  later(env);
  await d.tick();
  assertStringIncludes(env.woken[0].text, "echo ***");
  const ws = d.state.watches["alfa/maile"];
  assertEquals(ws.failures, 1);
  assertEquals(ws.next, env.clock.now + backoff(1));
  assertStringIncludes(ws.error!, "zerwane przy ***");
  later(env);
  await d.tick();
  assertEquals(d.state.watches["alfa/maile"].failures, 2);
  const stateText = await Deno.readTextFile(`${env.dir}/dane/stan.json`);
  for (
    const text of [stateText, env.logs.join("\n"), env.woken[0].text]
  ) {
    assert(!text.includes(PASSWORD));
    assert(!text.includes("klucz-jev-abc"));
  }
});

Deno.test("demon: lawina ponad porcję – jedno wybudzenie z limitem długości, reszta po identyfikatorach", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  await d.tick();
  for (let uid = 1; uid <= ITEM_LIMIT + 3; uid++) {
    env.server.add(uid, mail({ subject: `M${uid} ${"x".repeat(150)}` }));
  }
  later(env);
  await d.tick();
  later(env, 5_000);
  await d.tick();
  assertEquals(env.woken.length, 1);
  const text = env.woken[0].text;
  assert(text.length < WAKE_CHARS + REST_CHARS + 2_000, `${text.length}`);
  assertStringIncludes(text, `Nowe elementy: ${ITEM_LIMIT + 3}.`);
  assertStringIncludes(text, "Pozostałe pasujące elementy bez szczegółów");
  assertStringIncludes(text, `UID ${ITEM_LIMIT + 3}`);
  assert(!text.includes("kolejne nowe elementy"));
});

Deno.test("demon: wybudzenie pełne emoji i znaków złożonych mieści się w limicie jednostek UTF-16 (R1-7)", async () => {
  const env = await setup();
  // Litera z dziesięcioma znakami łączącymi: 11 jednostek UTF-16, jeden grafem.
  const heavy = "a" +
    "\u0300\u0301\u0302\u0303\u0304\u0305\u0306\u0307\u0308\u0309";
  const long = heavy.repeat(240) + "😀🇵🇱";
  // Instrukcja na granicy limitu pliku (2000 jednostek).
  const instruction = (heavy + "😀").repeat(150);
  assert(instruction.length <= 2_000);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa").replace(
      'wiadomosc = "Sprawdź nowe maile."',
      `wiadomosc = "${instruction}"`,
    ),
  );
  const d = await env.daemon();
  await d.tick();
  for (let uid = 1; uid <= 30; uid++) {
    env.server.add(
      uid,
      [
        `From: ${long} <a${uid}@example.com>`,
        `To: ${long} <b@example.org>`,
        `Subject: ${uid} ${long}`,
        `Date: ${long}`,
        `Message-ID: <${uid}${long}@example.com>`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Treść.",
        "",
      ].join("\r\n"),
    );
  }
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  const text = env.woken[0].text;
  assert(text.length <= WAKE_LIMIT, `${text.length} > ${WAKE_LIMIT}`);
  assert(text.isWellFormed(), "bez połówek par zastępczych");
  // Każde pole skrócone do 200 jednostek, cięte na granicy grafemu.
  for (const line of text.split("\n").filter((l) => l.includes("«"))) {
    const value = line.slice(line.indexOf("«") + 1, line.lastIndexOf("»"));
    assert(value.length <= 200, `pole ${value.length}`);
    assert(!/^\p{M}/u.test(value), "pole nie zaczyna się od znaku łączącego");
  }
  assertStringIncludes(text, "Nowe elementy: 30.");
});

Deno.test("demon: ponad ROUNDS porcji – reszta w następnym wybudzeniu, nic nie ginie", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  await d.tick();
  const total = ITEM_LIMIT * ROUNDS + 3;
  for (let uid = 1; uid <= total; uid++) {
    env.server.add(uid, mail({ subject: `M${uid}` }));
  }
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "kolejne nowe elementy");
  assertStringIncludes(env.woken[0].text, `UID ${ITEM_LIMIT * ROUNDS}`);
  later(env, 5_000);
  await d.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[1].text, "Nowe elementy: 3.");
  assertStringIncludes(env.woken[1].text, `UID ${total}`);
});

Deno.test("backoff rośnie do 30 min", () => {
  assertEquals(backoff(1), 60_000);
  assertEquals(backoff(3), 240_000);
  assertEquals(backoff(20), 1_800_000);
});

const FILE_ALFA = () => FILE("maile", "bot-alfa");

async function started(env: Env): Promise<Daemon> {
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, FILE_ALFA());
  const d = await env.daemon();
  await d.tick();
  return d;
}

Deno.test("demon: wybudzenie idzie dopiero po trwałym zapisie kursora i kolejki", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({ subject: "Nowy" }));
  env.saveFails.value = true;
  later(env);
  await d.tick();
  assertEquals(env.woken, [], "zapis się nie udał: nie wysyłamy");
  assertEquals(d.state.deliveries.length, 1);
  assertStringIncludes(env.logs.join("\n"), "nie zapisano stanu: dysk pełny");
  env.saveFails.value = false;
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
});

Deno.test("demon: ID wybudzenia wynika z treści przebiegu", async () => {
  const result = {
    items: [{ ref: "UID 5", fields: {}, text: "" }],
    cursor: 5,
    notes: [],
    more: false,
    origin: {
      kind: "poczta",
      parts: [{ name: "konto", value: "a" }, {
        name: "UIDVALIDITY",
        value: "1",
      }],
    },
  };
  const id = await deliveryId("alfa/maile", result);
  assertEquals(await deliveryId("alfa/maile", { ...result }), id);
  assert(
    await deliveryId("alfa/maile", {
      ...result,
      items: [{ ref: "UID 6", fields: {}, text: "" }],
    }) !== id,
  );
  assert(await deliveryId("beta/maile", result) !== id);
});

Deno.test("demon (L1-10, runda 2): ID wybudzenia uwzględnia dane kontroli; bez nich wzór jak dawniej", async () => {
  const item = (check?: string) => ({
    ref: "okno tydzien, reset 1, budżet 20 pp",
    fields: {},
    text: "",
    ...(check !== undefined ? { check } : {}),
  });
  const result = (check?: string) => ({
    items: [item(check)],
    cursor: null,
    notes: [],
    more: false,
  });
  const one = await deliveryId("alfa/limity", result('{"scopes":["alfa"]}'));
  const two = await deliveryId(
    "alfa/limity",
    result('{"scopes":["alfa","gamma"]}'),
  );
  assert(one !== two, "nowy zakres przy tym samym budżecie i resecie");
  // Źródła bez danych kontroli (poczta, zulip, plik): ID jak przed zmianą,
  // więc kolejka zapisana starszą wersją nie dubluje wybudzeń.
  const bytes = new TextEncoder().encode(
    JSON.stringify(["alfa/maile", "", [item().ref], []]),
  );
  const hex = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  ).map((b) => b.toString(16).padStart(2, "0")).join("");
  assertEquals(await deliveryId("alfa/maile", result()), hex.slice(0, 16));
});

Deno.test("demon: niedoręczone wybudzenie czeka bez końca (ponad 24 h), z przerwą do 30 min", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({}));
  env.wakeFails.value = true;
  for (let i = 0; i < 60; i++) {
    later(env, 31 * 60_000);
    await d.tick();
  }
  assertEquals(d.state.deliveries.length, 1);
  const delivery = d.state.deliveries[0];
  assert(delivery.attempts >= 50, String(delivery.attempts));
  assert(delivery.next - env.clock.now <= 30 * 60_000);
  env.wakeFails.value = false;
  later(env, 31 * 60_000);
  await d.tick();
  assertEquals(env.woken.length, 1);
});

Deno.test("demon: cel z aktualnej konfiguracji; usunięta czujka – wybudzenie usunięte z logiem", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({}));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-nowy-watek"),
  );
  env.wakeFails.value = false;
  later(env);
  await d.tick();
  assertEquals(env.woken.map((w) => w.thread), ["bot-nowy-watek"]);

  env.server.add(2, mail({}));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("inna", "bot-alfa"),
  );
  later(env);
  await d.tick();
  assertEquals(
    d.state.deliveries.filter((x) => x.watch === "alfa/maile"),
    [],
  );
  assertStringIncludes(
    env.logs.join("\n"),
    "alfa/maile: czujki już nie ma, usunięto niedoręczone wybudzenie",
  );
});

Deno.test("demon: przebieg, którego konfiguracja zmieniła się w trakcie, nie zapisuje wyniku", async () => {
  const env = await setup();
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, FILE_ALFA());
  const d = await env.daemon();
  let release!: () => void;
  env.gate.wait = new Promise((r) => (release = r));
  await d.reload();
  d.startDue();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE_ALFA().replace("Sprawdź nowe maile.", "Inna, dłuższa instrukcja."),
  );
  await d.reload();
  release();
  env.gate.wait = undefined;
  await d.tick();
  assertStringIncludes(env.logs.join("\n"), "wynik odrzucony");
});

Deno.test("demon: błąd dostępu do pliku albo katalogu botów nie kasuje kursora", async () => {
  const env = await setup();
  const d = await started(env);
  const cursor = d.state.watches["alfa/maile"].cursor;
  await Deno.chmod(`${env.bots}/alfa`, 0o000);
  try {
    later(env);
    await d.tick();
    assertEquals(d.state.watches["alfa/maile"]?.cursor, cursor);
    assert(d.state.files["alfa"], "błąd widoczny w statusie");
  } finally {
    await Deno.chmod(`${env.bots}/alfa`, 0o755);
  }
  await Deno.rename(env.bots, `${env.bots}-x`);
  later(env);
  await d.tick();
  assertEquals(d.state.watches["alfa/maile"]?.cursor, cursor);
  assert(d.state.dirError);
  await Deno.rename(`${env.bots}-x`, env.bots);
  later(env);
  await d.tick();
  assertEquals(d.state.dirError, undefined);
  assertEquals(d.state.files, {});
});

Deno.test("demon: oba pliki stanu zepsute – start z uwagą o przerwanej ciągłości i nadrobienie", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({ subject: "Przed awarią" }));
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  await Deno.writeTextFile(`${env.dir}/dane/stan.json`, "{zepsuty");
  await Deno.writeTextFile(`${env.dir}/dane/stan.prev.json`, "[]");
  env.server.add(2, mail({ subject: "W czasie awarii" }));
  const again = await env.daemon();
  await again.tick();
  assertEquals(env.woken.length, 2);
  const text = env.woken[1].text;
  assertStringIncludes(text, "Ciągłość przerwana");
  assertStringIncludes(text, "W czasie awarii");
  assertStringIncludes(text, "zgłoszone już wcześniej");
  const week = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  assertStringIncludes(text, `nadrabia maile od ${week}`);
});

Deno.test("demon: zła encja w mailu nie blokuje skrzynki", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(
    1,
    mail({
      subject: "HTML",
      extra: "Content-Type: text/html",
      body: "&#99999999;",
    }),
  );
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertEquals(d.state.watches["alfa/maile"].failures, 0);
});

Deno.test("demon: pętla zdejmuje nasłuch abort po każdym tyknięciu", async () => {
  const env = await setup();
  const listeners = new Set<unknown>();
  let ticks = 0;
  let aborted = false;
  const signal = {
    get aborted() {
      return aborted;
    },
    addEventListener: (_: string, fn: unknown) => {
      listeners.add(fn);
      if (++ticks >= 20) aborted = true;
    },
    removeEventListener: (_: string, fn: unknown) => listeners.delete(fn),
  } as unknown as AbortSignal;
  const d = new Daemon({
    botsDir: env.bots,
    store: new StateStore(`${env.dir}/dane`),
    wake: () => Promise.resolve(),
    deps: { secret: () => Promise.reject(new Error("brak")) },
    log: () => {},
    tickMs: 1,
  });
  await d.run(signal);
  assertEquals(ticks, 20);
  assertEquals(listeners.size, 0);
});

Deno.test("demon: każde odrzucenie przez Jev zapisane w dzienniku z UID i oceną", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa", JEV),
  );
  const d = await env.daemon();
  await d.tick();
  env.server.add(1, mail({ subject: "Ogłoszenia parafialne" }));
  env.jev.score = 0.1;
  later(env);
  await d.tick();
  assertEquals(env.woken, []);
  assert(
    env.logs.some((l) =>
      l.startsWith("alfa/maile UID 1: pominięty") && l.includes("jev: 0.10")
    ),
    env.logs.join("\n"),
  );
});

Deno.test("demon: awaria IMAP przed pierwszym przebiegiem – stan zapisany tak, że da się go wczytać", async () => {
  const env = await setup();
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, FILE_ALFA());
  env.server.conn = () => {
    throw new Error("serwer leży");
  };
  const d = await env.daemon();
  await d.tick();
  assertEquals(d.state.watches["alfa/maile"].failures, 1);
  const store = new StateStore(`${env.dir}/dane`);
  const loaded = await store.load(false);
  assertEquals(loaded.watches["alfa/maile"].cursor, null);
});

Deno.test("demon: puls nie przepisuje pliku stanu z kursorami", async () => {
  const env = await setup();
  const d = await started(env);
  const path = `${env.dir}/dane/stan.json`;
  const before = await Deno.readTextFile(path);
  const mtime = (await Deno.stat(path)).mtime?.getTime();
  for (let i = 0; i < 3; i++) {
    env.clock.now += 61_000;
    await d.reload();
  }
  assertEquals(await Deno.readTextFile(path), before);
  assertEquals((await Deno.stat(path)).mtime?.getTime(), mtime);
  assertEquals(
    await Deno.readTextFile(`${env.dir}/dane/puls`),
    new Date(env.clock.now).toISOString() + "\n",
  );
});

Deno.test("demon: zmiana pliku przy tym samym mtime i rozmiarze jest wykrywana", async () => {
  const env = await setup();
  const d = await started(env);
  const path = `${env.bots}/alfa/czujki.toml`;
  const { mtime } = await Deno.stat(path);
  env.server.add(1, mail({}));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  await Deno.writeTextFile(path, FILE("maile", "bot-beta"));
  await Deno.utime(path, mtime!, mtime!);
  env.wakeFails.value = false;
  later(env);
  await d.tick();
  assertEquals(env.woken.map((w) => w.thread), ["bot-beta"]);
});

Deno.test("demon: przy nieczytelnym katalogu botów wybudzenia czekają", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({}));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  env.wakeFails.value = false;
  await Deno.rename(env.bots, `${env.bots}-x`);
  later(env);
  await d.tick();
  assertEquals(env.woken, [], "cel z pamięci nie jest pewny");
  assertEquals(d.state.deliveries.length, 1);
  await Deno.rename(`${env.bots}-x`, env.bots);
  later(env);
  await d.tick();
  assertEquals(env.woken.map((w) => w.thread), ["bot-alfa"]);
});

Deno.test("demon: zmiana wątku w trakcie przebiegu IMAP – nic do starego wątku, mail dochodzi do nowego", async () => {
  const env = await setup();
  const d = await started(env);
  const path = `${env.bots}/alfa/czujki.toml`;
  env.server.add(1, mail({ subject: "W trakcie" }));
  later(env);
  let release!: () => void;
  env.gate.wait = new Promise((r) => (release = r));
  const reached = new Promise<void>((r) => (env.gate.reached = r));
  const tick = d.tick();
  await reached;
  env.gate.reached = undefined;
  // Plik zmienia się, zanim demon zdąży go przeskanować w kolejnym tyknięciu.
  await Deno.writeTextFile(path, FILE("maile", "bot-nowy"));
  release();
  env.gate.wait = undefined;
  await tick;
  assertEquals(env.woken, [], "nic do starego wątku");
  await d.tick();
  assertEquals(env.woken.map((w) => w.thread), ["bot-nowy"]);
  assertStringIncludes(env.woken[0].text, "W trakcie");
});

Deno.test("demon: plik bota zmieniony albo nieczytelny tuż przed doręczeniem – cel z pliku, nie z pamięci", async () => {
  const env = await setup();
  const d = await started(env);
  const path = `${env.bots}/alfa/czujki.toml`;
  const delivering = () =>
    (d as unknown as { delivering?: Promise<void> }).delivering;
  env.server.add(1, mail({}));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  env.clock.now += 31_000; // ponowienie należne, przebieg czujki jeszcze nie
  await d.reload();
  await Deno.chmod(path, 0o000);
  try {
    d.startDue();
    await delivering();
    assertEquals(env.woken, [], "nieczytelny plik: wybudzenie czeka");
  } finally {
    await Deno.chmod(path, 0o644);
  }
  await d.reload();
  await Deno.writeTextFile(path, FILE("maile", "bot-nowy"));
  d.startDue();
  await delivering();
  assertEquals(env.woken.map((w) => w.thread), ["bot-nowy"]);
});

Deno.test("demon: utrata stanu – przerwa przed zapisem nowego stanu nie gubi nadrabiania", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  await Deno.writeTextFile(`${env.dir}/dane/stan.json`, "{zepsuty");
  await Deno.writeTextFile(`${env.dir}/dane/stan.prev.json`, "[]");
  env.server.add(2, mail({ subject: "W czasie awarii" }));
  await env.daemon(); // wczytuje stan, odkłada złe pliki i „pada” przed zapisem
  const again = await env.daemon();
  await again.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[1].text, "Ciągłość przerwana");
  assertStringIncludes(env.woken[1].text, "W czasie awarii");
});

Deno.test("demon: utrata stanu – czujka z chwilowo błędnego pliku też nadrabia; znacznik zdjęty dopiero po wszystkich", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/beta/czujki.toml`,
    FILE("maile", "bot-beta"),
  );
  const d = await started(env);
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 2);
  await Deno.writeTextFile(`${env.dir}/dane/stan.json`, "{zepsuty");
  await Deno.writeTextFile(`${env.dir}/dane/stan.prev.json`, "[]");
  env.server.add(2, mail({ subject: "W czasie awarii" }));
  const beta = `${env.bots}/beta/czujki.toml`;
  await Deno.writeTextFile(beta, "[[czujka]\nzepsuty");
  const again = await env.daemon();
  await again.tick();
  assertEquals(env.woken.map((w) => w.thread).slice(2), ["bot-alfa"]);
  const marker = `${env.dir}/dane/odzyskiwanie.json`;
  assert(await Deno.stat(marker), "beta jeszcze nie nadrobiła");
  later(env);
  await again.tick();
  // Restart w międzyczasie też nie gubi nadrabiania bety.
  const third = await env.daemon();
  await Deno.writeTextFile(beta, FILE("maile", "bot-beta"));
  later(env);
  await third.tick();
  const last = env.woken.at(-1)!;
  assertEquals(last.thread, "bot-beta");
  assertStringIncludes(last.text, "Ciągłość przerwana");
  assertStringIncludes(last.text, "W czasie awarii");
  later(env);
  await third.tick();
  await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
  // Czujka dodana świadomie po zakończonym odzyskiwaniu zaczyna normalnie.
  await Deno.writeTextFile(
    beta,
    FILE("maile", "bot-beta") + FILE("nowa", "bot-beta"),
  );
  const count = env.woken.length;
  later(env);
  await third.tick();
  later(env);
  await third.tick();
  assertEquals(
    env.woken.length,
    count,
    "nowa czujka: punkt startowy, bez budzenia",
  );
});

Deno.test("demon: nieczytelne pliki stanu albo znacznik nie zatrzymują demona; nadrabianie", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  const data = `${env.dir}/dane`;
  await Deno.chmod(`${data}/stan.json`, 0o000);
  await Deno.chmod(`${data}/stan.prev.json`, 0o000);
  env.server.add(2, mail({ subject: "W czasie awarii" }));
  const again = await env.daemon();
  await again.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[1].text, "Ciągłość przerwana");
  assertStringIncludes(env.woken[1].text, "W czasie awarii");
  // Znacznik bez praw do odczytu przy dobrym stanie: start, zdjęcie znacznika.
  const marker = `${data}/odzyskiwanie.json`;
  await Deno.writeTextFile(marker, "{}");
  await Deno.chmod(marker, 0o000);
  const third = await env.daemon();
  later(env);
  await third.tick();
  await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
  assertEquals(env.woken.length, 2);
});

Deno.test("demon: utrata stanu – znacznik zostaje, aż czujka nadrobi cały zakres, nie tylko pierwszą porcję", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  await Deno.writeTextFile(`${env.dir}/dane/stan.json`, "{zepsuty");
  await Deno.writeTextFile(`${env.dir}/dane/stan.prev.json`, "[]");
  // Więcej niż jeden przebieg (ROUNDS porcji po ITEM_LIMIT).
  for (let uid = 2; uid <= ITEM_LIMIT * ROUNDS + 2; uid++) {
    env.server.add(uid, mail({ subject: `Awaria ${uid}` }));
  }
  const marker = `${env.dir}/dane/odzyskiwanie.json`;
  const again = await env.daemon();
  await again.tick();
  later(env);
  await again.tick();
  assert(await Deno.stat(marker), "po pierwszej porcji nadrabianie trwa");
  const texts = env.woken.map((w) => w.text).join("\n");
  assertStringIncludes(texts, `Nowe elementy: ${ITEM_LIMIT * ROUNDS}.`);
  later(env);
  await again.tick();
  await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
  const last = env.woken.at(-1)!.text;
  assertStringIncludes(last, `UID ${ITEM_LIMIT * ROUNDS + 2}`);
});

Deno.test("demon: błędny plik usunięty w czasie postoju nie blokuje końca odzyskiwania", async () => {
  const env = await setup();
  const beta = `${env.bots}/beta/czujki.toml`;
  await Deno.writeTextFile(beta, "[[czujka]\nzepsuty");
  const d = await started(env);
  assert(d.state.files.beta);
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  await Deno.writeTextFile(`${env.dir}/dane/stan.json`, "{zepsuty");
  await Deno.writeTextFile(`${env.dir}/dane/stan.prev.json`, "[]");
  const marker = `${env.dir}/dane/odzyskiwanie.json`;
  // Odzyskiwanie trwa (beta błędna), demon staje.
  let again = await env.daemon();
  await again.tick();
  assert(await Deno.stat(marker));
  assert(again.state.files.beta);
  // W czasie postoju plik bety znika.
  await Deno.remove(beta);
  again = await env.daemon();
  assert(again.state.files.beta, "błąd zapamiętany w stanie");
  await again.tick();
  later(env);
  await again.tick();
  assertEquals(again.state.files, {});
  await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
});

/** Tyknięcie, w którym plik bota zmienia się, gdy przebieg czeka na IMAP. */
async function tickWithEdit(
  env: Env,
  d: Daemon,
  edit = (text: string) =>
    text.replace("Sprawdź nowe maile.", "Inna instrukcja."),
): Promise<void> {
  const path = `${env.bots}/alfa/czujki.toml`;
  let release!: () => void;
  env.gate.wait = new Promise((r) => (release = r));
  const reached = new Promise<void>((r) => (env.gate.reached = r));
  const tick = d.tick();
  await reached;
  env.gate.reached = undefined;
  await Deno.writeTextFile(path, edit(await Deno.readTextFile(path)));
  release();
  env.gate.wait = undefined;
  await tick;
  assertStringIncludes(env.logs.join("\n"), "wynik odrzucony");
}

Deno.test("demon: punkt startowy przetrwa odrzucony pierwszy przebieg; mail z okna dochodzi", async () => {
  const env = await setup();
  env.server.add(1, mail({ subject: "Stary" }));
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, FILE_ALFA());
  const d = await env.daemon();
  await tickWithEdit(env, d);
  env.server.add(2, mail({ subject: "W oknie" }));
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "W oknie");
  assertStringIncludes(env.woken[0].text, "Inna instrukcja.");
  assert(!env.woken[0].text.includes("Stary"));
});

Deno.test("demon: początek nadrabiania przetrwa odrzucony przebieg (granica bez zmian, notatka dochodzi)", async () => {
  const env = await setup();
  const d = await started(env);
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  await Deno.writeTextFile(`${env.dir}/dane/stan.json`, "{zepsuty");
  await Deno.writeTextFile(`${env.dir}/dane/stan.prev.json`, "[]");
  env.server.add(2, mail({ subject: "W czasie awarii" }));
  const again = await env.daemon();
  await tickWithEdit(env, again);
  const cursor = again.state.watches["alfa/maile"].cursor as {
    catchUp?: { until: number };
  };
  assertEquals(cursor.catchUp?.until, 2, "granica z pierwszego przebiegu");
  env.server.add(3, mail({ subject: "W oknie" }));
  later(env);
  await again.tick();
  const text = env.woken.slice(1).map((w) => w.text).join("\n");
  assertStringIncludes(text, "Ciągłość przerwana");
  assertStringIncludes(text, "W czasie awarii");
  assertStringIncludes(text, "W oknie");
});

Deno.test("demon: niższy start_uid dodany w trakcie pierwszego przebiegu wygrywa z punktem z odrzuconego przebiegu", async () => {
  const env = await setup();
  env.server.add(1, mail({ subject: "Pierwszy" }));
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, FILE_ALFA());
  const d = await env.daemon();
  await tickWithEdit(
    env,
    d,
    (text) =>
      text.replace(
        'konto = "przyklad.mail"',
        'konto = "przyklad.mail"\nstart_uid = 0',
      ),
  );
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "Pierwszy");
  // Zatwierdzony kursor nie wraca już do start_uid.
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
});

const TIMED = (plan: string, extra = "") => `
[[czujka]]
nazwa = "maile"
watek = "bot-alfa"
${plan}
wiadomosc = "Sprawdź nowe maile."
${extra}

[czujka.zrodlo]
typ = "poczta"
konto = "przyklad.mail"
`;

const iso = (text: string) => Date.parse(text);

async function timed(env: Env, plan: string, extra = "", now?: string) {
  if (now) env.clock.now = iso(now);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TIMED(plan, extra),
  );
  const d = await env.daemon();
  await d.tick();
  return d;
}

Deno.test("demon: stałe godziny – punkt startowy od razu, potem tylko o wskazanych godzinach", async () => {
  const env = await setup();
  const d = await timed(
    env,
    `strefa = "UTC"\no = ["07:00", "15:00"]`,
    "",
    "2026-12-10T10:00:00Z",
  );
  const ws = () => d.state.watches["alfa/maile"];
  assert(ws().cursor !== null, "poczta ustala punkt od razu");
  assertEquals(ws().next, iso("2026-12-10T15:00:00Z"));
  env.server.add(1, mail({ subject: "Nowy" }));
  env.clock.now = iso("2026-12-10T14:59:00Z");
  await d.tick();
  assertEquals(env.woken, []);
  env.clock.now = iso("2026-12-10T15:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertEquals(ws().next, iso("2026-12-11T07:00:00Z"));
});

Deno.test("demon: stałe godziny – terminy pominięte przez postój dają jeden przebieg i jedno wybudzenie", async () => {
  const env = await setup();
  await timed(
    env,
    `strefa = "UTC"\no = ["07:00", "15:00"]`,
    "",
    "2026-12-10T10:00:00Z",
  );
  for (let uid = 1; uid <= 3; uid++) env.server.add(uid, mail({}));
  // Demon stał od 10.12 do 12.12 wieczorem: cztery terminy minęły.
  env.clock.now = iso("2026-12-12T20:00:00Z");
  const again = await env.daemon();
  await again.tick();
  await again.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "Nowe elementy: 3.");
  assertEquals(
    again.state.watches["alfa/maile"].next,
    iso("2026-12-13T07:00:00Z"),
  );
  env.clock.now += 60 * 60_000;
  await again.tick();
  assertEquals(env.woken.length, 1);
});

Deno.test("demon: cisza – nie sprawdza i nie budzi, po ciszy jedno wybudzenie z całością", async () => {
  const env = await setup();
  const d = await timed(
    env,
    `co = "1m"\nstrefa = "UTC"`,
    `[czujka.cisza]\ngodziny = "06:00-22:00"`,
    "2026-12-10T21:00:00Z",
  );
  const runs = () => d.state.watches["alfa/maile"].lastRun;
  const before = runs();
  env.clock.now = iso("2026-12-10T23:00:00Z");
  for (let uid = 1; uid <= 60; uid++) env.server.add(uid, mail({}));
  for (let i = 0; i < 5; i++) {
    later(env, 30 * 60_000);
    await d.tick();
  }
  assertEquals(env.woken, []);
  assertEquals(runs(), before, "w ciszy brak przebiegów");
  assertEquals(
    d.quietUntil(d.current("alfa/maile")!)?.until,
    iso("2026-12-11T06:00:00Z"),
  );
  env.clock.now = iso("2026-12-11T06:00:10Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "Nowe elementy: 60.");
  assertStringIncludes(env.woken[0].text, "UID 60");
});

Deno.test("demon: cisza – wybudzenie z kolejki czeka do końca ciszy", async () => {
  const env = await setup();
  const d = await timed(
    env,
    `co = "1m"\nstrefa = "UTC"`,
    `[czujka.cisza]\ngodziny = "06:00-22:00"`,
    "2026-12-10T21:50:00Z",
  );
  env.server.add(1, mail({}));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  env.clock.now = iso("2026-12-10T23:00:00Z");
  await d.tick();
  assertEquals(env.woken, []);
  env.clock.now = iso("2026-12-11T06:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertEquals(d.state.deliveries, []);
});

Deno.test("demon: zmiana planu (co → o, potem strefa) niczego nie gubi i nie przesuwa ponad nowy plan", async () => {
  const env = await setup();
  const d = await timed(env, `co = "1m"`, "", "2026-12-10T10:00:00Z");
  const ws = () => d.state.watches["alfa/maile"];
  const old = ws().next;
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TIMED(`strefa = "UTC"\no = ["07:00"]`),
  );
  await d.tick();
  // Zaległy termin starego planu zostaje (wcześniejszy niż jutro 07:00).
  assertEquals(ws().next, old);
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertEquals(ws().next, iso("2026-12-11T07:00:00Z"));
  // Inna strefa: 07:00 w Tokio (22:00 UTC) jest wcześniej niż 07:00 UTC.
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TIMED(`strefa = "Asia/Tokyo"\no = ["07:00"]`),
  );
  await d.tick();
  assertEquals(ws().next, iso("2026-12-10T22:00:00Z"));
  env.server.add(2, mail({}));
  env.clock.now = iso("2026-12-10T22:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[1].text, "UID 2");
  assertEquals(ws().next, iso("2026-12-11T22:00:00Z"));
});

Deno.test("demon: stan sprzed harmonogramów (bez pola plan) wczytany bez utraty kursora", async () => {
  const env = await setup();
  env.server.add(1, mail({}));
  const d = await timed(env, `co = "2m"`, "", "2026-12-10T10:00:00Z");
  const cursor = d.state.watches["alfa/maile"].cursor;
  // Kształt stanu z wersji 60aff62: czujka z kursorem poczty, bez `plan`.
  const path = `${env.dir}/dane/stan.json`;
  const saved = JSON.parse(await Deno.readTextFile(path));
  delete saved.watches["alfa/maile"].plan;
  assertEquals(Object.keys(saved.watches["alfa/maile"]).sort(), [
    "cursor",
    "failures",
    "lastRun",
    "next",
  ]);
  await Deno.writeTextFile(path, JSON.stringify(saved));
  const again = await env.daemon();
  await again.tick();
  const ws = again.state.watches["alfa/maile"];
  assertEquals(ws.cursor, cursor);
  assertEquals(ws.plan, "co 120000");
  assert(ws.next <= env.clock.now + 120_000);
  env.server.add(2, mail({}));
  later(env, 121_000);
  await again.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "UID 2");
  assert(!env.woken[0].text.includes("UID 1\n"));
});

Deno.test("demon: termin minięty w trakcie długiego przebiegu wykonuje się raz (R1-3)", async () => {
  const env = await setup();
  const d = await timed(
    env,
    `strefa = "UTC"\no = ["09:00", "09:05"]`,
    "",
    "2026-12-10T08:00:00Z",
  );
  const ws = () => d.state.watches["alfa/maile"];
  env.server.add(1, mail({}));
  env.clock.now = iso("2026-12-10T09:00:00Z");
  // Przebieg o 09:00 kończy się o 09:15, po terminie 09:05.
  env.gate.reached = () => {
    env.clock.now = iso("2026-12-10T09:15:00Z");
  };
  await d.tick();
  env.gate.reached = undefined;
  assertEquals(env.woken.length, 1);
  assertEquals(ws().next, iso("2026-12-10T09:05:00Z"));
  env.server.add(2, mail({}));
  await d.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[1].text, "UID 2");
  assertEquals(ws().next, iso("2026-12-11T09:00:00Z"));
});

Deno.test("demon: błąd czasu jednej czujki nie zatrzymuje pozostałych (R1-1)", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-10T10:00:00Z");
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TIMED(
      `strefa = "UTC"\no = ["07:00"]`,
      `[czujka.cisza]\ngodziny = "06:00-22:00"`,
    ),
  );
  await Deno.writeTextFile(
    `${env.bots}/beta/czujki.toml`,
    FILE("maile", "bot-beta"),
  );
  const d = await env.daemon();
  await d.tick();
  // Zepsuta strefa (np. po zmianie danych stref w systemie): każde obliczenie
  // czasu tej czujki rzuca wyjątek.
  const broken = d.current("alfa/maile")!;
  broken.schedule!.zone = "Brak/Strefy";
  broken.quiet!.zone = "Brak/Strefy";
  d.state.watches["alfa/maile"].next = 0;
  d.state.watches["alfa/maile"].plan = "inny";
  env.server.add(1, mail({ subject: "Nowy" }));
  later(env);
  await d.tick();
  // Obie czujki działają: zepsuta jak bez ciszy (lepiej obudzić niż zgubić).
  assertEquals(env.woken.map((w) => w.thread).sort(), ["bot-alfa", "bot-beta"]);
  assert(env.logs.some((l) => l.startsWith("alfa/maile: nie obliczono ciszy")));
  assert(
    env.logs.some((l) =>
      l.startsWith("alfa/maile: nie wyznaczono terminu wg harmonogramu")
    ),
  );
});

const TASKS = `
[[czujka]]
nazwa = "pytania"
watek = "bot-alfa"
strefa = "UTC"
o = ["pn-pt 07:00", "pn-pt 13:00"]
wiadomosc = "Sprawdź pytania."

[czujka.zrodlo]
typ = "plik"
sciezka = "pytania.md"
`;

Deno.test("demon: plik o stałych godzinach – czeka do terminu, budzi raz o ten sam zbiór, lawina linii", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-10T10:00:00Z"); // czwartek
  const tasks = Array.from({ length: 30 }, (_, i) => `- [ ] pytanie ${i + 1}`);
  await Deno.writeTextFile(`${env.bots}/alfa/pytania.md`, tasks.join("\n"));
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, TASKS);
  const d = await env.daemon();
  await d.tick();
  assertEquals(env.woken, [], "nowa czujka pliku czeka do pierwszego terminu");
  assertEquals(
    d.state.watches["alfa/pytania"].next,
    iso("2026-12-10T13:00:00Z"),
  );
  env.clock.now = iso("2026-12-10T13:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  const text = env.woken[0].text;
  assertStringIncludes(text, "Pasujące linie: 30.");
  assertStringIncludes(text, "«- [ ] pytanie 1»");
  assertStringIncludes(text, "bez szczegółów: 10 z 30");
  assertStringIncludes(text, "linia 30 (nowa)");
  // Piątek 07:00: ten sam zbiór – bez wybudzenia; po weekendzie poniedziałek.
  env.clock.now = iso("2026-12-11T07:00:00Z");
  await d.tick();
  env.clock.now = iso("2026-12-11T13:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertEquals(
    d.state.watches["alfa/pytania"].next,
    iso("2026-12-14T07:00:00Z"),
  );
  await Deno.writeTextFile(
    `${env.bots}/alfa/pytania.md`,
    "- [ ] pytanie 1\n- [ ] inne\n",
  );
  env.clock.now = iso("2026-12-14T07:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[1].text, "linia 2 (nowa)");
  assert(!env.woken[1].text.includes("linia 1 (nowa)"));
});

Deno.test("demon: plik poza katalogiem bota – błąd źródła, bez wybudzenia", async () => {
  const env = await setup();
  await Deno.writeTextFile(`${env.dir}/obcy.md`, "- [ ] tajne\n");
  await Deno.symlink(`${env.dir}/obcy.md`, `${env.bots}/alfa/pytania.md`);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TASKS.replace(
      `strefa = "UTC"\no = ["pn-pt 07:00", "pn-pt 13:00"]`,
      `co = "1m"`,
    ),
  );
  const d = await env.daemon();
  await d.tick();
  assertEquals(env.woken, []);
  assertStringIncludes(
    d.state.watches["alfa/pytania"].error ?? "",
    "poza katalog",
  );
  assert(!JSON.stringify(d.state).includes("tajne"));
});

Deno.test("demon: zulip w ciszy – lawina nadrobiona jednym wybudzeniem, bez klucza w stanie", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-10T21:00:00Z");
  env.zulip.push({ id: 1, subject: "stara" });
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    `
[[czujka]]
nazwa = "czat"
watek = "bot-alfa"
co = "1m"
strefa = "UTC"
wiadomosc = "Sprawdź czat."

[czujka.zrodlo]
typ = "zulip"
konto = "przyklad.zulip"
kanal = "kanal-testowy"

[czujka.cisza]
godziny = "06:00-22:00"
`,
  );
  const d = await env.daemon();
  await d.tick();
  assertEquals(env.woken, [], "punkt startowy nie budzi");
  env.clock.now = iso("2026-12-10T23:00:00Z");
  for (let id = 2; id <= 131; id++) env.zulip.push({ id, subject: `t${id}` });
  for (let i = 0; i < 10; i++) {
    later(env, 30 * 60_000);
    await d.tick();
  }
  assertEquals(env.woken, [], "w ciszy nie budzi");
  env.clock.now = iso("2026-12-11T06:00:00Z");
  for (let i = 0; i < 3; i++) await d.tick();
  assertEquals(env.woken.length, 1);
  const text = env.woken[0].text;
  assertStringIncludes(text, "Nowe elementy: 130.");
  assertStringIncludes(text, "wiadomość 2");
  assertStringIncludes(text, "wiadomość 131");
  const saved = await Deno.readTextFile(`${env.dir}/dane/stan.json`);
  assert(!saved.includes(ZULIP_KEY));
  assert(!env.logs.join("\n").includes(ZULIP_KEY));
  later(env, 120_000);
  await d.tick();
  assertEquals(env.woken.length, 1, "bez powtórki");
});

const ZULIP_TIMED = (start: string, extra = "") => `
[[czujka]]
nazwa = "czat"
watek = "bot-alfa"
strefa = "UTC"
o = ["07:00"]
wiadomosc = "Sprawdź czat."
${extra}

[czujka.zrodlo]
typ = "zulip"
konto = "przyklad.zulip"
kanal = "kanal-testowy"
${start}
`;

Deno.test("demon: jawny punkt startowy przy stałych godzinach czeka do terminu – zulip i poczta (R1-4)", async () => {
  for (const kind of ["zulip", "poczta"]) {
    const env = await setup();
    env.clock.now = iso("2026-12-10T10:00:00Z");
    env.zulip.push({ id: 1, subject: "a" }, { id: 2, subject: "b" });
    env.server.add(1, mail({}));
    env.server.add(2, mail({}));
    await Deno.writeTextFile(
      `${env.bots}/alfa/czujki.toml`,
      kind === "zulip"
        ? ZULIP_TIMED("start_id = 0")
        : TIMED(`strefa = "UTC"\no = ["07:00"]`, "").replace(
          `konto = "przyklad.mail"`,
          `konto = "przyklad.mail"\nstart_uid = 0`,
        ),
    );
    const d = await env.daemon();
    await d.tick();
    const id = kind === "zulip" ? "alfa/czat" : "alfa/maile";
    assertEquals(env.woken, [], `${kind}: nie sprawdza przed terminem`);
    assertEquals(d.state.watches[id].next, iso("2026-12-11T07:00:00Z"));
    env.clock.now = iso("2026-12-11T07:00:00Z");
    await d.tick();
    assertEquals(env.woken.length, 1, kind);
    assertStringIncludes(env.woken[0].text, "Nowe elementy: 2.");
  }
});

Deno.test("demon: punkt „od teraz” ustalany także w ciszy – wiadomości z czasu ciszy nie giną", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-10T23:00:00Z");
  env.zulip.push({ id: 1, subject: "stara" });
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    ZULIP_TIMED("", `[czujka.cisza]\ngodziny = "06:00-22:00"`),
  );
  const d = await env.daemon();
  await d.tick();
  assert(d.state.watches["alfa/czat"].cursor !== null, "punkt ustalony");
  env.clock.now = iso("2026-12-11T02:00:00Z");
  env.zulip.push({ id: 2, subject: "w ciszy" });
  await d.tick();
  assertEquals(env.woken, []);
  env.clock.now = iso("2026-12-11T07:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "Nowe elementy: 1.");
  assertStringIncludes(env.woken[0].text, "wiadomość 2");
});

Deno.test("demon: nieudane pierwsze połączenie w ciszy ponawiane w ciszy – nocna wiadomość nie ginie (R2-2)", async () => {
  const quiet = `strefa = "UTC"\ncisza = { godziny = "06:00-22:00" }`;
  for (const kind of ["poczta", "zulip", "plik"]) {
    const env = await setup();
    env.clock.now = iso("2026-12-10T23:00:00Z");
    env.server.add(1, mail({ subject: "stara" }));
    env.zulip.push({ id: 1, subject: "stara" });
    await Deno.writeTextFile(`${env.bots}/alfa/zadania.md`, "- [ ] stare\n");
    const toml = kind === "poczta"
      ? FILE("maile", "bot-alfa").replace('co = "1m"', `co = "1m"\n${quiet}`)
      : kind === "zulip"
      ? ZULIP_TIMED("", quiet).replace(
        'strefa = "UTC"\no = ["07:00"]',
        'co = "1m"',
      )
      : `[[czujka]]\nnazwa = "zadania"\nwatek = "bot-alfa"\nco = "1m"\n${quiet}\n` +
        `[czujka.zrodlo]\ntyp = "plik"\nsciezka = "zadania.md"\n`;
    await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, toml);
    // Pierwsze połączenie o 23:00 kończy się błędem.
    const original = env.server.conn.bind(env.server);
    env.server.conn = () => {
      throw new Error("chwilowy błąd sieci");
    };
    env.zulipDown.value = true;
    const path = `${env.bots}/alfa/zadania.md`;
    await Deno.chmod(path, 0o000);
    const d = await env.daemon();
    await d.tick();
    const id = d.watches()[0].id;
    assertEquals(d.state.watches[id].cursor, null, kind);
    assertEquals(d.state.watches[id].failures, 1, kind);
    env.server.conn = original;
    env.zulipDown.value = false;
    await Deno.chmod(path, 0o644);
    // Ponowienie w zwykłym rytmie, nadal w ciszy: punkt ustalony bez budzenia.
    for (let i = 0; i < 3; i++) {
      later(env);
      await d.tick();
    }
    assert(d.state.watches[id].cursor !== null, `${kind}: punkt w ciszy`);
    assertEquals(d.state.watches[id].error, undefined, kind);
    assertEquals(env.woken, [], kind);
    // Nowa wiadomość w nocy.
    env.clock.now = iso("2026-12-11T02:00:00Z");
    env.server.add(2, mail({ subject: "nocna" }));
    env.zulip.push({ id: 2, subject: "nocna" });
    await Deno.writeTextFile(
      `${env.bots}/alfa/zadania.md`,
      "- [ ] stare\n- [ ] nocne\n",
    );
    await d.tick();
    assertEquals(env.woken, [], kind);
    env.clock.now = iso("2026-12-11T06:00:10Z");
    await d.tick();
    assertEquals(env.woken.length, 1, kind);
    const text = env.woken[0].text;
    if (kind === "poczta") assertStringIncludes(text, "UID 2");
    if (kind === "zulip") assertStringIncludes(text, "wiadomość 2");
    if (kind === "plik") {
      // Nic nie zgłoszono w ciszy: po niej cały stan, oba jako nowe.
      assertStringIncludes(text, "linia 1 (nowa)");
      assertStringIncludes(text, "linia 2 (nowa)");
      assertStringIncludes(text, "nocne");
    }
    if (kind !== "plik") assertEquals(text.includes("stara"), false, kind);
  }
});

Deno.test("demon: termin, który minął w trakcie serii porcji, wykonuje się raz po jej zakończeniu (R1-3)", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-10T08:50:00Z");
  const tasks = Array.from({ length: 620 }, (_, i) => `- [ ] pytanie ${i + 1}`);
  const path = `${env.bots}/alfa/pytania.md`;
  await Deno.writeTextFile(path, tasks.join("\n"));
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TASKS.replace(
      'o = ["pn-pt 07:00", "pn-pt 13:00"]',
      'o = ["09:00", "09:05"]',
    ),
  );
  const d = await env.daemon();
  await d.tick();
  const ws = () => d.state.watches["alfa/pytania"];
  assertEquals(ws().next, iso("2026-12-10T09:00:00Z"));
  env.clock.now = iso("2026-12-10T09:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1, "pierwsza porcja");
  assertEquals(ws().seriesStart, iso("2026-12-10T09:00:00Z"));
  // Kolejna porcja dopiero po 09:05 (np. długie filtry albo przestój).
  env.clock.now = iso("2026-12-10T09:15:00Z");
  await d.tick();
  assertEquals(env.woken.length, 2, "druga, ostatnia porcja");
  assertEquals(ws().seriesStart, undefined);
  assertEquals(ws().next, iso("2026-12-10T09:05:00Z"), "zaległy termin");
  // Zaległy przebieg 09:05 wykonuje się raz (nowa seria) i widzi nową linię.
  await Deno.writeTextFile(path, ["- [ ] pilne", ...tasks].join("\n"));
  later(env, 10_000);
  await d.tick();
  assertEquals(env.woken.length, 3);
  assertStringIncludes(env.woken[2].text, "pilne");
  later(env, 10_000);
  await d.tick();
  assertEquals(env.woken.length, 4, "druga porcja nowej serii");
  assertEquals(ws().next, iso("2026-12-11T09:00:00Z"));
  const lastRun = ws().lastRun;
  for (let i = 0; i < 5; i++) {
    later(env, 60_000);
    await d.tick();
  }
  assertEquals(ws().lastRun, lastRun, "tylko raz");
  assertEquals(env.woken.length, 4);
});

Deno.test("demon: błąd źródła w trakcie serii porcji nie gubi zaległego terminu (R1-3)", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-10T08:59:00Z");
  const tasks = Array.from({ length: 620 }, (_, i) => `- [ ] pytanie ${i + 1}`);
  const path = `${env.bots}/alfa/pytania.md`;
  await Deno.writeTextFile(path, tasks.join("\n"));
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TASKS.replace(
      'o = ["pn-pt 07:00", "pn-pt 13:00"]',
      'o = ["09:00", "09:05"]',
    ),
  );
  const d = await env.daemon();
  await d.tick();
  const ws = () => d.state.watches["alfa/pytania"];
  env.clock.now = iso("2026-12-10T09:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  // Druga porcja: plik chwilowo nieczytelny (i zmieniony, więc migawka
  // pierwszej porcji nie wystarczy), ponowienia aż do 09:20.
  await Deno.utime(path, new Date(), new Date(Date.now() + 5_000));
  await Deno.chmod(path, 0o000);
  later(env, 10_000);
  await d.tick();
  assertEquals(ws().failures, 1);
  assertEquals(ws().seriesStart, iso("2026-12-10T09:00:00Z"));
  await Deno.chmod(path, 0o644);
  env.clock.now = iso("2026-12-10T09:20:00Z");
  await d.tick();
  assertEquals(env.woken.length, 2, "seria dokończona");
  assertEquals(ws().next, iso("2026-12-10T09:05:00Z"), "zaległy termin");
});

Deno.test("demon: plik ponad jeden przebieg – reszta linii oceniona filtrami w kolejnym wybudzeniu (R1-2)", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-10T10:00:00Z");
  const tasks = Array.from({ length: 620 }, (_, i) => `- [ ] pytanie ${i + 1}`);
  await Deno.writeTextFile(`${env.bots}/alfa/pytania.md`, tasks.join("\n"));
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TASKS + `
[[czujka.filtr]]
typ = "slowa"
slowa = ["pytanie 6"]
`,
  );
  const d = await env.daemon();
  await d.tick();
  env.clock.now = iso("2026-12-10T13:00:00Z");
  await d.tick();
  later(env, 10_000);
  await d.tick();
  later(env, 10_000);
  await d.tick();
  assertEquals(env.woken.length, 2);
  // Pierwszy przebieg: linie 1–500 (pasują 6 i 60–69).
  assertStringIncludes(env.woken[0].text, "Pasujące linie: 11.");
  assertStringIncludes(env.woken[0].text, "kolejne nowe elementy");
  // Drugi: linie 501–620 ocenione filtrem (pasują 600–620).
  assertStringIncludes(env.woken[1].text, "Pasujące linie: 21.");
  assertStringIncludes(env.woken[1].text, "linia 620");
  assert(
    env.logs.some((l) =>
      l.includes("linia 550 (nowa):") && l.includes("pominięty")
    ),
  );
  assertEquals(
    d.state.watches["alfa/pytania"].next,
    iso("2026-12-11T07:00:00Z"),
  );
});

Deno.test("demon: plik – uwaga o porcjach tylko przy wybudzeniu z trafieniem, limit budzi sam raz (R2-3)", async () => {
  const run = async (lines: number, slowa: string) => {
    const env = await setup();
    env.clock.now = iso("2026-12-10T10:00:00Z");
    const tasks = Array.from(
      { length: lines },
      (_, i) => `- [ ] pytanie ${i + 1}`,
    );
    await Deno.writeTextFile(`${env.bots}/alfa/pytania.md`, tasks.join("\n"));
    await Deno.writeTextFile(
      `${env.bots}/alfa/czujki.toml`,
      TASKS + `
[[czujka.filtr]]
typ = "slowa"
slowa = ["${slowa}"]
`,
    );
    const d = await env.daemon();
    await d.tick();
    env.clock.now = iso("2026-12-10T13:00:00Z");
    for (let i = 0; i < 40; i++) {
      await d.tick();
      later(env, 10_000);
    }
    return { env, d };
  };
  // 1100 linii, filtr odrzuca wszystkie: żadnego wybudzenia.
  let { env, d } = await run(1100, "nic-takiego");
  assertEquals(env.woken, []);
  assertEquals(
    d.state.watches["alfa/pytania"].next,
    iso("2026-12-11T07:00:00Z"),
    "seria porcji zakończona",
  );
  // Trafienie w drugiej porcji: uwaga o porcjach tylko przy nim.
  ({ env } = await run(1100, "pytanie 700"));
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "pytanie 700");
  assertStringIncludes(env.woken[0].text, "porcjami");
  // Ponad twardy limit pasujących linii, filtr odrzuca: jedno wybudzenie z
  // samym ostrzeżeniem.
  ({ env } = await run(5_001, "nic-takiego"));
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "śledzi tylko pierwsze 5000");
  assert(!env.woken[0].text.includes("porcjami"));
  // Zapowiedź kolejnych porcji nie obiecuje wybudzenia, którego nie będzie.
  assertStringIncludes(
    env.woken[0].text,
    "obudzi ponownie tylko wtedy, gdy któryś przejdzie przez filtry",
  );
  assert(!env.woken[0].text.includes("następnym wybudzeniu"));
});

Deno.test("demon: plik o stałej godzinie w ciszy – punkt w ciszy, pełny przebieg raz po ciszy (R2-2)", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-10T05:00:00Z");
  const path = `${env.bots}/alfa/pytania.md`;
  await Deno.writeTextFile(path, "- [ ] pierwsze\n");
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    TASKS.replace('o = ["pn-pt 07:00", "pn-pt 13:00"]', 'o = ["07:00"]')
      .replace(
        'strefa = "UTC"',
        'strefa = "UTC"\ncisza = { godziny = "08:00-22:00" }',
      ),
  );
  const d = await env.daemon();
  await d.tick();
  const ws = () => d.state.watches["alfa/pytania"];
  assertEquals(ws().next, iso("2026-12-10T07:00:00Z"), "czeka do terminu");
  assertEquals(ws().cursor, null);
  env.clock.now = iso("2026-12-10T07:00:00Z");
  await d.tick();
  assert(ws().cursor !== null, "punkt ustalony w ciszy");
  assertEquals(env.woken, []);
  for (let i = 0; i < 5; i++) {
    later(env, 60_000);
    await d.tick();
  }
  assertEquals(env.woken, [], "w ciszy nie budzi");
  env.clock.now = iso("2026-12-10T08:00:05Z");
  await d.tick();
  later(env, 10_000);
  await d.tick();
  assertEquals(env.woken.length, 1, "po ciszy raz");
  assertStringIncludes(env.woken[0].text, "linia 1 (nowa)");
  assertEquals(ws().next, iso("2026-12-11T07:00:00Z"));
});

/** Czujka limitów na krótkich, zmyślonych parametrach (cache na dysku). */
const LIMITS = (cache: string, extra = "") => `
[[czujka]]
nazwa = "limity"
watek = "bot-limity"
srodowisko = "srodowisko-zdalne-1"
co = "5m"
wiadomosc = "Sprawdź świeżość i zdecyduj."
[czujka.zrodlo]
typ = "limity"
historia = "1h"
min_probek = 6
luka = "10m"
horyzont = "48h"
waznosc = "15m"
odstep = "30m"
[[czujka.zrodlo.kolektor]]
nazwa = "host-a"
typ = "cache"
katalog = "${cache}"
[[czujka.zrodlo.okno]]
nazwa = "tydzien"
pomiary = ["host-a:dostawca/weekly"]
[[czujka.zrodlo.pula]]
nazwa = "alfa"
modele = "Model Alfa"
hosty = ["host-a"]
prace = ["weryfikacja"]
budzet = "tydzien"
${extra}`;

/** Drugie okno z krótkim ograniczeniem (osobny sygnał, inny termin ważności). */
const LIMITS_BETA = `
[[czujka.zrodlo.okno]]
nazwa = "drugie"
pomiary = ["host-a:dostawca/drugie"]
[[czujka.zrodlo.okno]]
nazwa = "krotkie"
pomiary = ["host-a:dostawca/krotkie"]
[[czujka.zrodlo.pula]]
nazwa = "beta"
modele = "Model Beta"
hosty = ["host-a"]
prace = ["testy"]
budzet = "drugie"
ograniczenia = ["krotkie"]
`;

/** Termin resetu okna w atrapie (stały, jak u prawdziwego dostawcy). */
const LIMITS_RESET = 1_000_000 + 30 * 3_600_000;
/** Reset krótkiego okna: 10 min po pierwszym możliwym sygnale (60 min). */
const SHORT_RESET = 1_000_000 + 70 * 60_000;

async function limitsTick(
  env: Env,
  d: Daemon,
  cache: string,
  used: number,
  beta = false,
) {
  await limitsWrite(env, cache, used, beta);
  await d.tick();
}

/** Zapisuje odczyt atrapy kolektora (bez przebiegu). */
async function limitsWrite(
  env: Env,
  cache: string,
  used: number,
  beta = false,
) {
  const window = (id: string, usedPercent: number, reset: number) => ({
    id,
    usedPercent,
    resetsAt: new Date(reset).toISOString(),
  });
  await Deno.writeTextFile(
    `${cache}/dostawca.json`,
    JSON.stringify({
      status: "ready",
      enabled: true,
      usageLimits: {
        checkedAt: new Date(env.clock.now).toISOString(),
        windows: [
          window("weekly", used, LIMITS_RESET),
          ...(beta
            ? [
              window("drugie", used, LIMITS_RESET),
              window("krotkie", 20, SHORT_RESET),
            ]
            : []),
        ],
      },
    }),
  );
}

/** Godzina próbek bez wybudzenia (zimny start), potem przebieg z sygnałem. */
async function limitsWarmUp(env: Env, d: Daemon, cache: string, beta = false) {
  for (let i = 0; i < 12; i++) {
    await limitsTick(env, d, cache, 10 + i * 0.1, beta);
    assertEquals(env.woken, [], `przebieg ${i}`);
    later(env, 5 * 60_000);
  }
}

Deno.test("demon: sygnał limitów z terminem ważności do wątku w połączonym środowisku; wygasły porzucony", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  await limitsTick(env, d, cache, 11.2);
  assertEquals(env.woken.length, 1);
  assertEquals(env.woken[0].thread, "bot-limity");
  assertEquals(env.woken[0].environment, "srodowisko-zdalne-1");
  assertStringIncludes(env.woken[0].text, "okno tydzien");
  assertStringIncludes(env.woken[0].text, "zakres alfa");
  assertStringIncludes(env.woken[0].text, "weryfikacja (tylko te typy pracy)");
  assertStringIncludes(env.woken[0].text, "wazny_do: «");
  assertStringIncludes(env.woken[0].text, "ponownie sprawdź świeży odczyt");
});

Deno.test("demon: sygnał limitów niedoręczony do wygaśnięcia jest porzucony", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  // T3 leży od chwili sygnału aż do jego wygaśnięcia.
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1);
  const expires = d.state.deliveries[0].expires!;
  assertEquals(expires, env.clock.now + 15 * 60_000);
  let used = 11.2;
  for (let i = 0; i < 3; i++) {
    later(env, 5 * 60_000);
    await limitsTick(env, d, cache, used += 0.1);
  }
  assertEquals(env.clock.now, expires);
  env.wakeFails.value = false;
  later(env, 60_000);
  await limitsTick(env, d, cache, used);
  assertEquals(env.woken.length, 0, "wygasły sygnał nie budzi");
  assertEquals(d.state.deliveries.length, 0);
  assert(env.logs.some((l) => l.includes("wygasło przed doręczeniem")));
});

Deno.test("demon (L1-1): ponowienie wysyłki ponownie ocenia limity i wycofuje sygnał", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1, "pierwsza wysyłka nieudana");
  // Przed ponowieniem okno się wyczerpało: sygnał nie może już wyjść.
  env.wakeFails.value = false;
  later(env, 60_000);
  await limitsTick(env, d, cache, 100);
  assertEquals(env.woken, []);
  assertEquals(d.state.deliveries.length, 0);
  assert(
    env.logs.some((l) =>
      l.includes("wycofane przed doręczeniem: okno tydzien nie ma już nadwyżki")
    ),
    env.logs.join("\n"),
  );
});

Deno.test("demon (L2-1): termin ważności sprawdzany ponownie po ponownej ocenie, tuż przed wysyłką", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1, "pierwsza wysyłka nieudana");
  const expires = d.state.deliveries[0].expires!;
  let used = 11.2;
  for (let i = 0; i < 2; i++) {
    later(env, 5 * 60_000);
    await limitsTick(env, d, cache, used += 0.1);
  }
  // Minutę przed terminem: sygnał wciąż ważny, ale ponowna ocena (odczyt
  // kolektorów) trwa tak długo, że termin mija.
  later(env, 4 * 60_000);
  assert(env.clock.now < expires, "przed ponowną oceną sygnał jest ważny");
  env.wakeFails.value = false;
  d.state.deliveries[0].next = env.clock.now;
  env.sourceNow = () => {
    env.clock.now = Math.max(env.clock.now, expires + 1000);
  };
  await limitsTick(env, d, cache, used);
  assertEquals(env.woken, [], "wygasły po ponownej ocenie sygnał nie budzi");
  assertEquals(d.state.deliveries.length, 0);
  assert(
    env.logs.some((l) => l.includes("wygasło przed doręczeniem")),
    env.logs.join("\n"),
  );
});

Deno.test("demon (L1-1, runda 2): zmienione prace zakresu przed wysyłką wycofują sygnał", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1, "pierwsza wysyłka nieudana");
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    LIMITS(cache).replace('prace = ["weryfikacja"]', 'prace = ["testy"]'),
  );
  env.wakeFails.value = false;
  later(env, 60_000);
  d.state.deliveries[0].next = env.clock.now;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(env.woken, [], "sygnał z dawnymi pracami nie budzi");
  assertEquals(d.state.deliveries.length, 0);
  assert(
    env.logs.some((l) => l.includes("zmieniły się zakresy lub prace")),
    env.logs.join("\n"),
  );
});

Deno.test("demon (L1-10, runda 2): nowy zakres przy tym samym budżecie i resecie to nowa dostawa, stara wycofana", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const config = (extra = "") =>
    LIMITS(cache, extra).replace('odstep = "30m"', 'odstep = "10m"');
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1, "pierwsza wysyłka nieudana");
  const old = d.state.deliveries[0].id;
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    config(`
[[czujka.zrodlo.pula]]
nazwa = "gamma"
modele = "Model Gamma"
hosty = ["host-a"]
prace = ["testy"]
budzet = "tydzien"
`),
  );
  env.wakeFails.value = false;
  const budget = `najwyżej ${
    /budżet (\d+) pp/.exec(env.logs.join("\n"))![1]
  } pp`;
  later(env, 10 * 60_000);
  // Stara dostawa czeka jeszcze w kolejce (następna próba za minutę), gdy
  // przebieg zgłasza nowy zakres – nie może zostać uznany za już zgłoszony.
  d.state.deliveries[0].next = env.clock.now + 60_000;
  // Ten sam trend zużycia: budżet i reset bez zmian, różni się tylko zakres.
  await limitsTick(env, d, cache, 11.4);
  assertEquals(env.woken.length, 1, env.logs.join("\n"));
  assertStringIncludes(env.woken[0].text, budget);
  assertStringIncludes(env.woken[0].text, "zakres gamma");
  assertStringIncludes(env.woken[0].text, "zakres alfa");
  assertEquals(
    d.state.deliveries.map((x) => x.id),
    [old],
    "nowa dostawa ma własne ID; stara czeka na swoją kolej",
  );
  later(env, 60_000);
  await limitsTick(env, d, cache, 11.42);
  assertEquals(env.woken.length, 1, "stara dostawa nie budzi drugi raz");
  assertEquals(d.state.deliveries, [], "stara wycofana");
  assert(
    env.logs.some((l) => l.includes("zmieniły się zakresy lub prace")),
    env.logs.join("\n"),
  );
});

Deno.test("demon (L1-10, runda 3): zakresy A → B → A – nowa dostawa o tym samym ID zastępuje starą w kolejce", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const config = (extra = "") =>
    LIMITS(cache, extra).replace('odstep = "30m"', 'odstep = "10m"');
  const B = `
[[czujka.zrodlo.pula]]
nazwa = "gamma"
modele = "Model Gamma"
hosty = ["host-a"]
prace = ["testy"]
budzet = "tydzien"
`;
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  // A: wysyłka nieudana, następna próba dopiero za godzinę.
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1);
  const old = d.state.deliveries[0];
  old.next = env.clock.now + 60 * 60_000;
  const oldExpires = old.expires!;
  env.wakeFails.value = false;
  // B: inny zakres, ten sam budżet i reset – osobna dostawa, doręczona.
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config(B));
  later(env, 10 * 60_000);
  await limitsTick(env, d, cache, 11.4);
  assertEquals(env.woken.length, 1, env.logs.join("\n"));
  assertStringIncludes(env.woken[0].text, "zakres gamma");
  // A znowu: ta sama treść sygnału, więc to samo ID co czekająca dostawa A.
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  later(env, 10 * 60_000);
  await limitsTick(env, d, cache, 11.6);
  assert(env.clock.now >= oldExpires, "kontrola: stara dostawa już wygasła");
  later(env, 60_000);
  await limitsTick(env, d, cache, 11.62);
  assertEquals(env.woken.length, 2, env.logs.join("\n"));
  assertStringIncludes(env.woken[1].text, "zakres alfa");
  assert(!env.woken[1].text.includes("zakres gamma"));
  assertStringIncludes(env.woken[1].text, old.id);
  assertEquals(d.state.deliveries, []);
  assert(
    !env.logs.some((l) => l.includes("wygasło przed doręczeniem")),
    env.logs.join("\n"),
  );
});

Deno.test("demon (L3-2): po wycofaniu okno wraca po upływie odstępu przy tym samym budżecie i resecie", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  let used = 11.2;
  await limitsTick(env, d, cache, used);
  assertEquals(d.state.deliveries.length, 1, "pierwsza wysyłka nieudana");
  // Prace zmienione przed wysyłką: dostawa wycofana.
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    LIMITS(cache).replace('prace = ["weryfikacja"]', 'prace = ["testy"]'),
  );
  env.wakeFails.value = false;
  later(env, 60_000);
  d.state.deliveries[0].next = env.clock.now;
  await limitsTick(env, d, cache, used);
  assertEquals(d.state.deliveries.length, 0);
  assert(env.logs.some((l) => l.includes("wycofane przed doręczeniem")));
  // Prace przywrócone, zanim minął odstęp: ten sam budżet, reset i zakresy
  // co w wycofanym zgłoszeniu.
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  for (let i = 0; i < 5; i++) {
    later(env, 5 * 60_000);
    await limitsTick(env, d, cache, used += 0.1);
  }
  assertEquals(env.woken, [], "przed upływem odstępu nic");
  later(env, 5 * 60_000);
  await limitsTick(env, d, cache, used += 0.1);
  assertEquals(env.woken.length, 1, env.logs.join("\n"));
  assertStringIncludes(env.woken[0].text, "weryfikacja (tylko te typy pracy)");
});

Deno.test("demon (L1-11): każde okno to osobne wybudzenie z własnym terminem ważności", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    LIMITS(cache, LIMITS_BETA),
  );
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache, true);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2, true);
  const expires = d.state.deliveries.map((x) => x.expires).sort();
  assertEquals(expires, [SHORT_RESET, env.clock.now + 15 * 60_000]);
  env.wakeFails.value = false;
  later(env, 60_000);
  await limitsTick(env, d, cache, 11.3, true);
  assertEquals(env.woken.length, 2);
  const beta = env.woken.find((w) => w.text.includes("okno drugie"))!.text;
  const alfa = env.woken.find((w) => w.text.includes("okno tydzien"))!.text;
  assertStringIncludes(beta, "zakres beta");
  assert(!beta.includes("zakres alfa"));
  assert(!alfa.includes("zakres beta"));
});

Deno.test("demon (L5-4): partia wpisów z jednego przebiegu trafia na dysk razem z nowym kursorem", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    LIMITS(cache, LIMITS_BETA),
  );
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache, true);
  env.wakeFails.value = true;
  const inner = d as unknown as {
    options: { store: { save(state: State): Promise<void> } };
    persist(): Promise<boolean>;
  };
  // Każdy zapis widziany przez magazyn (serializacja w chwili wywołania).
  const snapshots: State[] = [];
  const store = inner.options.store;
  const save = store.save.bind(store);
  store.save = (state) => {
    snapshots.push(JSON.parse(JSON.stringify(state)));
    return save(state);
  };
  // Zapis zlecony przez inną operację (np. koniec dostawy) zaraz po wstawieniu
  // wpisu – przy pierwszej okazji, gdy przebieg odda sterowanie.
  const queue = d.state.deliveries;
  queue.push = (...items) => {
    queueMicrotask(() => void inner.persist());
    return Array.prototype.push.apply(queue, items);
  };
  await limitsTick(env, d, cache, 11.2, true);
  const ids = d.state.deliveries.map((x) => x.id);
  assertEquals(ids.length, 2, env.logs.join("\n"));
  const cursor = JSON.stringify(d.state.watches[LIMITS_ID].cursor);
  const seen = snapshots.filter((s) =>
    s.deliveries.some((x) => ids.includes(x.id))
  );
  assert(seen.length > 0);
  for (const snapshot of seen) {
    assertEquals(snapshot.deliveries.map((x) => x.id).sort(), [...ids].sort());
    assertEquals(JSON.stringify(snapshot.watches[LIMITS_ID].cursor), cursor);
  }
});

Deno.test("demon (U-2): wątek w połączonym środowisku tylko osobnym poleceniem; bez niego nic nie idzie lokalnie", async () => {
  const env = await setup();
  const calls = `${env.dir}/wywolania`;
  const record = (name: string, tail: string) =>
    script(
      env.dir,
      name,
      `echo "${name} $*" >> "${calls}"; cat >/dev/null; ${tail}`,
    );
  const local = await record("t3-lokalne", `echo '{"ok":true}'`);
  const remote = await record(
    "t3-srodowiska",
    `echo 'Linked environment srodowisko-1: thread not found' >&2; exit 1`,
  );
  env.server.add(1, mail({ subject: "Stary" }));
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa").replace(
      'watek = "bot-alfa"',
      'watek = "bot-alfa"\nsrodowisko = "srodowisko-1"',
    ),
  );
  // Bez CZUJKA_T3_SRODOWISKA: zwykłe polecenie nie jest wołane wcale.
  env.wake = t3Waker(local);
  const d = await env.daemon();
  await d.tick();
  env.server.add(2, mail({ subject: "Nowy" }));
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1, "wybudzenie czeka w kolejce");
  assert(
    env.logs.some((l) => l.includes("brak CZUJKA_T3_SRODOWISKA")),
    env.logs.join("\n"),
  );
  assertEquals(
    await Deno.readTextFile(calls).catch(() => ""),
    "",
    "lokalny wątek o tym samym identyfikatorze nie dostał nic",
  );
  // Z osobnym poleceniem: odmowa środowiska to zwykły błąd do ponowienia.
  env.wake = t3Waker(local, remote);
  later(env, 10 * 60_000);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  assert(
    env.logs.some((l) =>
      l.includes("Linked environment srodowisko-1: thread not found")
    ),
    env.logs.join("\n"),
  );
  // Środowisko przyjmuje: doręczone osobnym poleceniem z --environment.
  await script(
    env.dir,
    "t3-srodowiska",
    `echo "t3-srodowiska $*" >> "${calls}"; cat >/dev/null; echo '{"ok":true}'`,
  );
  later(env, 60 * 60_000);
  await d.tick();
  assertEquals(d.state.deliveries.length, 0);
  const lines = (await Deno.readTextFile(calls)).trim().split("\n");
  assert(lines.every((l) => l.startsWith("t3-srodowiska ")), lines.join("\n"));
  assertEquals(
    lines.at(-1),
    "t3-srodowiska thread send --environment srodowisko-1 --no-answer bot-alfa - --json",
  );
});

Deno.test("demon (--no-answer): pytanie w wątku wstrzymuje wybudzenie, nie jest awarią i nic nie ginie", async () => {
  for (const environment of [undefined, "srodowisko-1"]) {
    const env = await setup();
    const cli = await t3Cli(env.dir, "cli", {
      version: "0.1.16",
      flag: true,
      answers: true,
    });
    env.wake = environment ? t3Waker("/nie-ma-t3", cli) : t3Waker(cli);
    const sent = () => Deno.readTextFile(`${env.dir}/wyslane`).catch(() => "");
    env.server.add(1, mail({ subject: "Stary" }));
    await Deno.writeTextFile(
      `${env.bots}/alfa/czujki.toml`,
      environment
        ? FILE("maile", "bot-alfa").replace(
          'watek = "bot-alfa"',
          `watek = "bot-alfa"\nsrodowisko = "${environment}"`,
        )
        : FILE("maile", "bot-alfa"),
    );
    let d = await env.daemon();
    await d.tick();
    await Deno.writeTextFile(`${env.dir}/pytanie`, "");
    env.server.add(2, mail({ subject: "Pierwszy" }));
    later(env);
    const since = env.clock.now;
    await d.tick();
    // Doba czekania: dużo prób, żadna nie liczy się jako awaria.
    for (let i = 0; i < 24; i++) {
      later(env, 60 * 60_000);
      await d.tick();
    }
    env.server.add(3, mail({ subject: "Drugi" }));
    later(env, 60 * 60_000);
    await d.tick();
    assertEquals(d.state.deliveries.length, 2);
    const [first, second] = d.state.deliveries;
    assertEquals(first.attempts, 0);
    assertEquals(first.error, undefined);
    assertEquals(first.awaitsAnswer, since);
    assertEquals(first.next, env.clock.now + AWAITS_ANSWER_MS);
    assertEquals(second.awaitsAnswer, undefined, "czeka za pierwszym");
    assertEquals(await sent(), "");
    assertEquals(
      env.logs.filter((l) => l.includes("czeka na odpowiedź")).length,
      1,
      "jeden wpis w dzienniku na czekanie",
    );
    assert(!env.logs.some((l) => l.includes("nie doręczono")));
    // Restart demona: kolejka z dysku, po odpowiedzi użytkownika wychodzi
    // wszystko, po kolei.
    d = await env.daemon();
    assertEquals(d.state.deliveries[0].awaitsAnswer, since);
    await Deno.remove(`${env.dir}/pytanie`);
    later(env, AWAITS_ANSWER_MS);
    await d.tick();
    assertEquals(d.state.deliveries.length, 0);
    const text = await sent();
    assert(text.indexOf("Pierwszy") >= 0, text);
    assert(text.indexOf("Drugi") > text.indexOf("Pierwszy"), text);
    assert(!text.includes("ODPOWIEDŹ"), text);
  }
});

Deno.test("demon (--no-answer): awaria i pytanie na przemian – licznik tylko z awarii", async () => {
  const env = await setup();
  env.server.add(1, mail({ subject: "Stary" }));
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  let failure: Error = new Error("serwer T3 nie działa");
  env.wake = () => Promise.reject(failure);
  const d = await env.daemon();
  await d.tick();
  env.server.add(2, mail({ subject: "Nowy" }));
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries[0].attempts, 1);
  failure = new AwaitsAnswerError();
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries[0].attempts, 1);
  assertEquals(d.state.deliveries[0].error, undefined);
  assertEquals(d.state.deliveries[0].awaitsAnswer, env.clock.now);
  failure = new Error("serwer T3 nie działa");
  later(env, AWAITS_ANSWER_MS);
  await d.tick();
  assertEquals(d.state.deliveries[0].attempts, 2);
  assertEquals(d.state.deliveries[0].awaitsAnswer, undefined);
  assertEquals(d.state.deliveries[0].error, "serwer T3 nie działa");
});

Deno.test("demon (C1-2): sygnał czekający na odpowiedź użytkownika wstrzymuje następne sygnały czujki", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    LIMITS(cache, LIMITS_BETA).replace('waznosc = "15m"', 'waznosc = "2h"'),
  );
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache, true);
  const wake = env.wake;
  env.wake = () => Promise.reject(new AwaitsAnswerError());
  await limitsTick(env, d, cache, 11.2, true);
  const order = d.state.deliveries.map((x) => x.id);
  assertEquals(order.length, 2, env.logs.join("\n"));
  assert(d.state.deliveries[0].awaitsAnswer !== undefined);
  assertEquals(d.state.deliveries[1].awaitsAnswer, undefined);
  // Użytkownik odpowiedział; pierwszy czeka jeszcze na termin ponowienia.
  env.wake = wake;
  later(env, 60_000);
  await limitsTick(env, d, cache, 11.3, true);
  assertEquals(env.woken, [], "drugi nie wyprzedza pierwszego");
  later(env, AWAITS_ANSWER_MS - 60_000);
  await limitsTick(env, d, cache, 11.4, true);
  assertEquals(
    env.woken.map((w) => w.text.match(/Dostawa: (\S+)/)![1]),
    order,
    env.logs.join("\n"),
  );
});

Deno.test("demon (C1-3): kod 0 z nieczytelnym wynikiem – jedna wysyłka, nic w kolejce", async () => {
  const env = await setup();
  const cli = await script(
    env.dir,
    "cli",
    `cat >/dev/null; echo x >> "${env.dir}/wyslane"; echo nie-json`,
  );
  env.wake = t3Waker(cli, undefined, { log: (line) => env.logs.push(line) });
  env.server.add(1, mail({ subject: "Stary" }));
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  await d.tick();
  env.server.add(2, mail({ subject: "Nowy" }));
  for (let i = 0; i < 3; i++) {
    later(env, 60 * 60_000);
    await d.tick();
  }
  assertEquals(await Deno.readTextFile(`${env.dir}/wyslane`), "x\n");
  assertEquals(d.state.deliveries, []);
  assert(env.logs.some((l) => l.includes("nieczytelny wynik")));
});

// ---------------------------------------------------------------- okna ciszy

/** pt 18:00 → sb 20:00 UTC; 2026-12-11 to piątek. */
const PAUSE = `[[okno_ciszy]]
strefa = "UTC"
od = { dzien = "pt", godzina = "18:00" }
do = { dzien = "sb", godzina = "20:00" }
`;

async function paused(env: Env, now: string, extra = "") {
  env.clock.now = iso(now);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    PAUSE + TIMED(`co = "1m"`, extra),
  );
  const d = await env.daemon();
  await d.tick();
  return d;
}

Deno.test("demon: okno ciszy – zbiera zdarzenia, nie budzi, po oknie jedno wybudzenie z całością", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T17:00:00Z");
  const ws = () => d.state.watches["alfa/maile"];
  env.clock.now = iso("2026-12-11T18:30:00Z");
  env.server.add(1, mail({ subject: "Pierwszy" }));
  await d.tick();
  const firstRun = ws().lastRun;
  assertEquals(firstRun, "2026-12-11T18:30:00.000Z", "w oknie przebiegi idą");
  env.clock.now = iso("2026-12-12T09:00:00Z");
  env.server.add(2, mail({ subject: "Drugi" }));
  await d.tick();
  assertEquals(env.woken, []);
  assertEquals(d.state.deliveries.length, 2);
  assertEquals(
    d.pausedUntil(d.current("alfa/maile")!)?.end,
    iso("2026-12-12T20:00:00Z"),
  );
  env.clock.now = iso("2026-12-12T19:59:00Z");
  await d.tick();
  assertEquals(env.woken, []);
  env.clock.now = iso("2026-12-12T20:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "zebrane w oknie ciszy (2)");
  assertStringIncludes(env.woken[0].text, "Pierwszy");
  assertStringIncludes(env.woken[0].text, "Drugi");
  assertEquals(d.state.deliveries, []);
  // Po oknie zwykły tryb: każde wybudzenie osobno, od razu.
  env.server.add(3, mail({ subject: "Trzeci" }));
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 2);
  assert(!env.woken[1].text.includes("zebrane w oknie ciszy"));
});

Deno.test("demon: okno ciszy – wybudzenie sprzed okna czeka do jego końca, nie przepada", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T17:58:00Z");
  env.server.add(1, mail({}));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  // Ponowienie wypada już w oknie.
  env.clock.now = iso("2026-12-11T18:00:00Z");
  await d.tick();
  assertEquals(env.woken, []);
  assertEquals(d.state.deliveries.length, 1, "czeka, nie przepada");
  env.clock.now = iso("2026-12-12T20:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  assert(!env.woken[0].text.includes("zebrane w oknie ciszy"));
});

Deno.test("demon: okno ciszy – własna lista czujki zastępuje okna pliku, pusta je wyłącza", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T19:00:00Z", "okno_ciszy = []");
  assertEquals(d.current("alfa/maile")!.pauses, undefined);
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
});

Deno.test("demon: okno ciszy – błąd okien pliku psuje tylko czujki bez własnej listy", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-11T10:00:00Z");
  const own = `[[czujka.okno_ciszy]]
strefa = "UTC"
od = { dzien = "nd", godzina = "01:00" }
do = { dzien = "nd", godzina = "02:00" }`;
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    PAUSE.replace('"pt"', '"piątek"') + TIMED(`co = "1m"`) +
      TIMED(`co = "1m"`, own).replace('nazwa = "maile"', 'nazwa = "inne"'),
  );
  const d = await env.daemon();
  await d.tick();
  assertEquals(d.state.files, {});
  assert(d.current("alfa/inne"), "czujka z własną listą działa");
  assertEquals(d.current("alfa/maile"), undefined);
});

// --- Wersje wpisów kolejki: kontrolowana kolejność zdarzeń (runda 4) ---

const LIMITS_ID = "alfa/limity";

/** Druga pula na tym samym budżecie: inny zakres, ta sama treść okna. */
const GAMMA = `
[[czujka.zrodlo.pula]]
nazwa = "gamma"
modele = "Model Gamma"
hosty = ["host-a"]
prace = ["testy"]
budzet = "tydzien"
`;

/**
 * Wstrzymuje pierwsze wywołanie metody źródła czujki do `release()`;
 * `reached` – wywołanie już trwa.
 */
function hold(d: Daemon, method: "poll" | "revalidate") {
  const source = d.current(LIMITS_ID)!.source as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const original = source[method].bind(source);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  source[method] = async (...args: unknown[]) => {
    source[method] = original;
    entered();
    await gate;
    return original(...args);
  };
  return { reached, release };
}

/** Oddaje pętlę zdarzeń, aż warunek się spełni (operacje w toku postępują). */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error(`nie doczekano się: ${what}`);
}

/** Zgłoszenie okna „tydzien” w kursorze czujki limitów. */
function signal(d: Daemon): { withdrawn?: true; version?: number } {
  const cursor = d.state.watches[LIMITS_ID].cursor as {
    signals: Record<string, { withdrawn?: true; version?: number }>;
  };
  return cursor.signals.tydzien;
}

/** Wybudzenia z daną dostawą (ID w treści). */
const wakesOf = (env: Env, id: string) =>
  env.woken.filter((w) => w.text.includes(`Dostawa: ${id}`)).length;

/**
 * Wspólny początek: A niedoręczone (następna próba za godzinę), potem zakres B
 * (inna dostawa) doręczony. Zwraca czekające A.
 */
async function pendingA(env: Env, cache: string, waznosc = "15m") {
  const config = (extra = "") =>
    LIMITS(cache, extra).replace('odstep = "30m"', 'odstep = "10m"')
      .replace('waznosc = "15m"', `waznosc = "${waznosc}"`);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1);
  const old = d.state.deliveries[0];
  old.next = env.clock.now + 60 * 60_000;
  env.wakeFails.value = false;
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config(GAMMA));
  later(env, 10 * 60_000);
  await limitsTick(env, d, cache, 11.4);
  assertEquals(env.woken.length, 1, env.logs.join("\n"));
  assertStringIncludes(env.woken[0].text, "zakres gamma");
  assert(!env.woken[0].text.includes(old.id));
  return { d, old, config };
}

Deno.test("demon (L4-1): ocena starej wersji kończy się po jej zastąpieniu – wynik odrzucony, nowa wersja doręczona raz", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const { d, old, config } = await pendingA(env, cache, "2h");
  // Ponowna ocena starego A (jeszcze w konfiguracji B: „zmieniły się
  // zakresy”) wstrzymana w połowie.
  old.next = env.clock.now;
  const held = hold(d, "revalidate");
  const first = d.tick();
  await held.reached;
  // W tym czasie konfiguracja wraca do A, a przebieg zgłasza A ponownie (ta
  // sama treść, to samo ID): nowa wersja zastępuje wpis.
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  later(env, 10 * 60_000);
  await limitsWrite(env, cache, 11.6);
  const second = d.tick();
  await until(
    () => d.state.deliveries[0]?.id === old.id && d.state.deliveries[0] !== old,
    "nowa wersja A w kolejce",
  );
  held.release();
  await Promise.all([first, second]);
  // Nowa wersja czeka albo już wyszła (zależnie od tego, czy zapis przebiegu
  // skończył się przed końcem oceny); ocena starej wersji bez skutku.
  assert(
    d.state.deliveries.every((x) => x.id === old.id && x !== old),
    env.logs.join("\n"),
  );
  assert(signal(d).version! > old.version!, "zgłoszenie nowej wersji");
  assert(
    !env.logs.some((l) => l.includes("wycofane przed doręczeniem")),
    "wynik oceny starej wersji odrzucony",
  );
  assertEquals(signal(d).withdrawn, undefined);
  later(env, 60_000);
  await limitsTick(env, d, cache, 11.62);
  assertEquals(wakesOf(env, old.id), 1, env.logs.join("\n"));
  assertStringIncludes(env.woken[1].text, "zakres alfa");
  assert(!env.woken[1].text.includes("zakres gamma"));
  assertEquals(d.state.deliveries, []);
  // Najwyżej raz: także po odstępie i po restarcie.
  let used = 11.62;
  for (let i = 0; i < 3; i++) {
    later(env, 10 * 60_000);
    await limitsTick(env, d, cache, used += 0.02);
  }
  const d2 = await env.daemon();
  later(env, 10 * 60_000);
  await limitsTick(env, d2, cache, used);
  assertEquals(wakesOf(env, old.id), 1, env.logs.join("\n"));
});

Deno.test("demon (L4-2): stara wersja wygasa w trakcie przebiegu tworzącego nową – wycofanie dotyczy tylko starej", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const { d, old, config } = await pendingA(env, cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  later(env, 10 * 60_000);
  assert(env.clock.now >= old.expires!, "kontrola: stara wersja wygasła");
  old.next = env.clock.now;
  await d.reload();
  // Przebieg (odczyt kolektorów) wstrzymany; w tym czasie doręczanie porzuca
  // wygasłą starą wersję.
  const held = hold(d, "poll");
  await limitsWrite(env, cache, 11.6);
  const tick = d.tick();
  await held.reached;
  await until(() => d.state.deliveries.length === 0, "porzucenie starej");
  assertEquals(d.state.watches[LIMITS_ID].withdrawals, [
    { check: old.check!, version: old.version! },
  ]);
  held.release();
  await tick;
  // Nowa wersja (to samo ID) doręczona zaraz po przebiegu.
  assertEquals(d.state.deliveries, [], env.logs.join("\n"));
  assertEquals(wakesOf(env, old.id), 1, env.logs.join("\n"));
  assert(signal(d).version! > old.version!, "zgłoszenie nowej wersji");
  assertEquals(signal(d).withdrawn, undefined, "nowe zgłoszenie nieoznaczone");
  assertEquals(d.state.watches[LIMITS_ID].withdrawals, undefined);
  // Po odstępie (10 min) przy tym samym budżecie A nie wychodzi drugi raz.
  let used = 11.62;
  for (let i = 0; i < 3; i++) {
    later(env, 10 * 60_000);
    await limitsTick(env, d, cache, used += 0.02);
  }
  const d2 = await env.daemon();
  later(env, 10 * 60_000);
  await limitsTick(env, d2, cache, used);
  assertEquals(wakesOf(env, old.id), 1, env.logs.join("\n"));
});

Deno.test("demon (L5-3): wysyłka do starego wątku nie zabiera nowszej wersji dla nowego wątku", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const { d, old, config } = await pendingA(env, cache, "2h");
  const to = (thread: string) =>
    config().replace('watek = "bot-limity"', `watek = "${thread}"`);
  // Stara wersja A wysyłana do starego wątku, wysyłka wstrzymana w połowie.
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, to("bot-limity"));
  old.next = env.clock.now;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  env.wake = async (thread, text, environment) => {
    env.wake = undefined;
    entered();
    await gate;
    env.woken.push({ thread, text, ...(environment ? { environment } : {}) });
  };
  const first = d.tick();
  await reached;
  assert(d.state.deliveries.includes(old), "wysyłana stara wersja");
  // W tym czasie zmienia się wątek docelowy, a przebieg zgłasza A ponownie
  // (to samo ID, nowa wersja – dla nowego wątku).
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, to("bot-nowy"));
  later(env, 10 * 60_000);
  await limitsWrite(env, cache, 11.6);
  const second = d.tick();
  await until(
    () => d.state.deliveries.some((x) => x.id === old.id && x !== old),
    "nowa wersja w kolejce",
  );
  release();
  await Promise.all([first, second]);
  later(env, 60_000);
  await limitsTick(env, d, cache, 11.62);
  const sent = env.woken.filter((w) => w.text.includes(`Dostawa: ${old.id}`));
  assertEquals(
    sent.map((w) => w.thread),
    ["bot-limity", "bot-nowy"],
    env.logs.join("\n"),
  );
  assertEquals(d.state.deliveries, []);
});

Deno.test("demon (L5-2): powrót do doręczonej wcześniej treści (A → A+G → A) dostaje nowe ID", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const config = (extra = "") =>
    LIMITS(cache, extra).replace('odstep = "30m"', 'odstep = "10m"');
  const idOf = (text: string) => /Dostawa: (\S+)/.exec(text)![1];
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  const d = await env.daemon();
  // Zużycie rośnie w tempie rozgrzewki: budżet (w dół) się nie zmienia.
  await limitsWarmUp(env, d, cache);
  await limitsTick(env, d, cache, 11.2);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config(GAMMA));
  later(env, 10 * 60_000);
  await limitsTick(env, d, cache, 11.4);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  later(env, 10 * 60_000);
  await limitsTick(env, d, cache, 11.6);
  assertEquals(env.woken.length, 3, env.logs.join("\n"));
  const ids = env.woken.map((w) => idOf(w.text));
  assertStringIncludes(env.woken[1].text, "zakres gamma");
  assert(!env.woken[2].text.includes("zakres gamma"));
  // Treść jak w pierwszym wybudzeniu (ID z treści to samo), ale odbiorca
  // dostaje nowe ID, a nie powtórkę doręczonego.
  assertEquals(new Set(ids).size, 3, ids.join(" "));
  assertEquals(ids[2], `${ids[0]}-1`);
  assertEquals(d.state.deliveries, []);
  // Zapamiętane doręczenia przetrwają restart.
  const d2 = await env.daemon();
  assertEquals(
    d2.state.watches[LIMITS_ID].delivered?.find((e) => e[0] === ids[0]),
    [ids[0], 2],
  );
});

Deno.test("demon (L4-3): nowa wersja nie dziedziczy gotowości starej – przy błędzie zapisu nie wychodzi, po restarcie raz", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const { d, old, config } = await pendingA(env, cache, "2h");
  // Stara wersja zapisana i ważna (następna próba za godzinę); nowa zastępuje
  // ją w przebiegu, którego zapis się nie udaje.
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  env.saveFails.value = true;
  later(env, 10 * 60_000);
  await limitsTick(env, d, cache, 11.6);
  assertEquals(d.state.deliveries.length, 1);
  assertEquals(d.state.deliveries[0].id, old.id);
  assert(d.state.deliveries[0] !== old, "zastąpiona w pamięci");
  later(env, 60_000);
  await limitsTick(env, d, cache, 11.62);
  assertEquals(wakesOf(env, old.id), 0, "niezapisana wersja nie wychodzi");
  assert(env.logs.some((l) => l.includes("nie zapisano stanu")));
  // Restart: stan z dysku (stara wersja i dawny kursor).
  env.saveFails.value = false;
  const d2 = await env.daemon();
  let used = 11.62;
  for (let i = 0; i < 12; i++) {
    later(env, 5 * 60_000);
    await limitsTick(env, d2, cache, used += 0.01);
  }
  assertEquals(wakesOf(env, old.id), 1, env.logs.join("\n"));
  assertEquals(d2.state.deliveries, []);
});

Deno.test("demon (L4-3): po udanym zapisie (bez restartu) nowa wersja wychodzi raz", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const { d, old, config } = await pendingA(env, cache, "2h");
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, config());
  env.saveFails.value = true;
  later(env, 10 * 60_000);
  await limitsTick(env, d, cache, 11.6);
  assertEquals(wakesOf(env, old.id), 0);
  env.saveFails.value = false;
  let used = 11.6;
  for (let i = 0; i < 12; i++) {
    later(env, 5 * 60_000);
    await limitsTick(env, d, cache, used += 0.01);
  }
  assertEquals(wakesOf(env, old.id), 1, env.logs.join("\n"));
  assertEquals(d.state.deliveries, []);
});

Deno.test("demon (L3-2): wygaśnięcie przy błędzie składni konfiguracji – wycofanie zapisane trwale i nałożone po naprawie", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1);
  const old = d.state.deliveries[0];
  env.wakeFails.value = false;
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, "[[czujka]\n");
  later(env, 16 * 60_000);
  await limitsTick(env, d, cache, 11.3);
  assertEquals(d.state.deliveries, []);
  assert(env.logs.some((l) => l.includes("wygasło przed doręczeniem")));
  const pending = [{ check: old.check!, version: old.version! }];
  assertEquals(d.state.watches[LIMITS_ID].withdrawals, pending);
  assertEquals(signal(d).withdrawn, undefined, "jeszcze nie nałożone");
  // Restart przy wciąż złej konfiguracji: zaległe wycofanie na dysku.
  const d2 = await env.daemon();
  assertEquals(d2.state.watches[LIMITS_ID].withdrawals, pending);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  later(env, 60_000);
  await limitsTick(env, d2, cache, 11.3);
  assertEquals(signal(d2).withdrawn, true, "nałożone po naprawie");
  assertEquals(d2.state.watches[LIMITS_ID].withdrawals, undefined);
  assertEquals(env.woken, [], "przed upływem odstępu okno nie wraca");
  // Po odstępie i odbudowie ciągłej historii po przerwie (2 h) okno wraca, raz.
  let used = 11.3;
  for (let i = 0; i < 30; i++) {
    later(env, 5 * 60_000);
    await limitsTick(env, d2, cache, used += 0.1);
  }
  assertEquals(env.woken.length, 1, env.logs.join("\n"));
  assertStringIncludes(env.woken[0].text, "zakres alfa");
});

Deno.test("demon (runda 4): wycofanie w trakcie równoległego przebiegu nie ginie pod kursorem tego przebiegu", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  const old = d.state.deliveries[0];
  env.wakeFails.value = false;
  // Okno wyczerpane: ponowna ocena wycofa A, a przebieg (wstrzymany) nie
  // zgłosi niczego nowego i zapisze kursor z odczytu sprzed wycofania.
  later(env, 5 * 60_000);
  old.next = env.clock.now;
  await limitsWrite(env, cache, 100);
  const held = hold(d, "poll");
  const tick = d.tick();
  await held.reached;
  await until(() => d.state.deliveries.length === 0, "wycofanie A");
  assert(env.logs.some((l) => l.includes("wycofane przed doręczeniem")));
  held.release();
  await tick;
  assertEquals(signal(d).withdrawn, true, env.logs.join("\n"));
  assertEquals(signal(d).version, old.version);
  assertEquals(d.state.watches[LIMITS_ID].withdrawals, undefined);
  assertEquals(env.woken, []);
});

Deno.test("demon (runda 4): oznaczenie przy samym wygaśnięciu – trwałe, nałożone w następnym przebiegu", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, LIMITS(cache));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  const old = d.state.deliveries[0];
  // Wygaśnięcie bez przebiegu w tym samym tyknięciu (czujka nie jest należna).
  later(env, 15 * 60_000);
  d.state.watches[LIMITS_ID].next = env.clock.now + 60_000;
  old.next = env.clock.now;
  await d.tick();
  assertEquals(d.state.deliveries, []);
  assertEquals(d.state.watches[LIMITS_ID].withdrawals, [
    { check: old.check!, version: old.version! },
  ]);
  // Restart w tym punkcie: wycofanie zapisane, nakładane przez nowy proces.
  env.wakeFails.value = false;
  const d2 = await env.daemon();
  later(env, 60_000);
  await limitsTick(env, d2, cache, 11.3);
  assertEquals(signal(d2).withdrawn, true);
  assertEquals(d2.state.watches[LIMITS_ID].withdrawals, undefined);
  assertEquals(env.woken, []);
});

Deno.test("demon (runda 4): kolejka sprzed wersjonowania (bez `version`) – ta sama dostawa, to samo ID, raz", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  await d.tick();
  env.server.add(5, mail({ subject: "Nowy" }));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  const id = d.state.deliveries[0].id;
  // Kształt kolejki z wersji 87b7809: wpis bez `version`, czujka bez
  // `withdrawals`.
  const path = `${env.dir}/dane/stan.json`;
  const saved = JSON.parse(await Deno.readTextFile(path));
  delete saved.deliveries[0].version;
  delete saved.watches["alfa/maile"].withdrawals;
  await Deno.writeTextFile(path, JSON.stringify(saved));
  env.wakeFails.value = false;
  const again = await env.daemon();
  assertEquals(again.state.deliveries[0].version, undefined);
  later(env);
  await again.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, `Dostawa: ${id}`);
  assertStringIncludes(env.woken[0].text, "UID 5");
  later(env);
  await again.tick();
  assertEquals(env.woken.length, 1, "brak powtórki");
  assertEquals(again.state.deliveries, []);
});

// --- Okna ciszy: poprawki po rundzie 1 przeglądu PR #2 ---

/** Okno ciszy w czwartek (1970-01-01, dzień zegara atrapy) w UTC. */
const THURSDAY_PAUSE = (from: string, to: string) =>
  `[[okno_ciszy]]
strefa = "UTC"
od = { dzien = "cz", godzina = "${from}" }
do = { dzien = "cz", godzina = "${to}" }
`;

Deno.test("demon (C1-1): okno ciszy z konfiguracji przeładowanej w trakcie ponownej oceny – wybudzenie czeka", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const path = `${env.bots}/alfa/czujki.toml`;
  const file = (from: string) =>
    THURSDAY_PAUSE(from, "23:00") +
    LIMITS(cache).replace('waznosc = "15m"', 'waznosc = "2h"');
  // Stara konfiguracja: cisza od 20:00 (zegar atrapy: czwartek ok. 01:00).
  await Deno.writeTextFile(path, file("20:00"));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  d.state.deliveries[0].next = env.clock.now;
  const held = hold(d, "revalidate");
  const run = d.tick();
  await held.reached;
  // W trakcie oceny nowa konfiguracja: cisza już trwa (od 00:00).
  await Deno.writeTextFile(path, file("00:00"));
  await d.reload();
  assert(d.pausedUntil(d.current(LIMITS_ID)!), "nowa konfiguracja: cisza");
  held.release();
  await run;
  assertEquals(env.woken, [], "wysyłka według aktualnej konfiguracji");
  assertEquals(d.state.deliveries.length, 1, "czeka, nie przepada");
});

Deno.test("demon (C2-1): okno ciszy zapisane w trakcie ponownej oceny, bez przeładowania – wybudzenie czeka", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const path = `${env.bots}/alfa/czujki.toml`;
  const file = (from: string) =>
    THURSDAY_PAUSE(from, "23:00") +
    LIMITS(cache).replace('waznosc = "15m"', 'waznosc = "2h"');
  await Deno.writeTextFile(path, file("20:00"));
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  d.state.deliveries[0].next = env.clock.now;
  const held = hold(d, "revalidate");
  const run = d.tick();
  await held.reached;
  // Plik zmienia się w trakcie oceny; ocena wraca przed kolejnym przeładowaniem.
  await Deno.writeTextFile(path, file("00:00"));
  held.release();
  await run;
  assertEquals(env.woken, [], env.logs.join("\n"));
  assertEquals(d.state.deliveries.length, 1, "czeka, nie przepada");
  assert(env.logs.some((l) => l.includes("w trakcie ponownej oceny")));
});

Deno.test("demon (C1-1, C2-1, runda 3): starszy odczyt pliku bota nie zastępuje nowszego", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const path = `${env.bots}/alfa/czujki.toml`;
  const file = (from: string) =>
    THURSDAY_PAUSE(from, "23:00") +
    LIMITS(cache).replace('waznosc = "15m"', 'waznosc = "2h"');
  await Deno.writeTextFile(path, file("20:00"));
  const d = await env.daemon();
  await d.tick();
  assertEquals(d.pausedUntil(d.current(LIMITS_ID)!), null);
  // Przeładowanie A odczytuje stary plik, ale kończy dopiero później.
  const read = Deno.readTextFile;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  // deno-lint-ignore no-explicit-any
  (Deno as any).readTextFile = async (...args: Parameters<typeof read>) => {
    if (String(args[0]) !== path) return read(...args);
    // deno-lint-ignore no-explicit-any
    (Deno as any).readTextFile = read;
    const text = await read(...args);
    entered();
    await gate;
    return text;
  };
  try {
    const slow = d.reload();
    await reached;
    // Plik zmienia się, a nowszy odczyt (B) wczytuje nową konfigurację.
    await Deno.writeTextFile(path, file("00:00"));
    await d.reload();
    assert(d.pausedUntil(d.current(LIMITS_ID)!), "nowa konfiguracja: cisza");
    release();
    await slow;
  } finally {
    // deno-lint-ignore no-explicit-any
    (Deno as any).readTextFile = read;
  }
  assert(
    d.pausedUntil(d.current(LIMITS_ID)!),
    "starszy odczyt nie przywraca starej konfiguracji",
  );
});

Deno.test("demon (C2-1): historia i wątek zmienione w trakcie ponownej oceny – ocena według nowej konfiguracji, bez wysyłki", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const path = `${env.bots}/alfa/czujki.toml`;
  const base = LIMITS(cache).replace('waznosc = "15m"', 'waznosc = "2h"');
  await Deno.writeTextFile(path, base);
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2);
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  d.state.deliveries[0].next = env.clock.now;
  const held = hold(d, "revalidate");
  const run = d.tick();
  await held.reached;
  await Deno.writeTextFile(
    path,
    base.replace('historia = "1h"', 'historia = "24h"')
      .replace('watek = "bot-limity"', 'watek = "bot-nowy"'),
  );
  held.release();
  await run;
  assertEquals(env.woken, [], env.logs.join("\n"));
  // Następny przebieg ocenia według nowej konfiguracji: sygnał odrzucony.
  later(env, 60_000);
  await limitsTick(env, d, cache, 11.25);
  assertEquals(env.woken, [], env.logs.join("\n"));
  assertEquals(d.state.deliveries, []);
  assert(env.logs.some((l) => l.includes("wycofane przed doręczeniem")));
});

Deno.test("demon (C1-1): granica okna mija w trakcie składania wybudzenia – sprawdzenie tuż przed wysyłką", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T17:50:00Z");
  env.server.add(1, mail({}));
  env.wakeFails.value = true;
  later(env);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  env.clock.now = iso("2026-12-11T17:59:59Z");
  d.state.deliveries[0].next = env.clock.now;
  // Składanie treści trwa, a w tym czasie zaczyna się okno (18:00).
  const inner = d as unknown as {
    pauseBatch: (...args: unknown[]) => unknown;
  };
  const original = inner.pauseBatch.bind(d);
  inner.pauseBatch = (...args: unknown[]) => {
    const batch = original(...args);
    env.clock.now = iso("2026-12-11T18:00:00Z");
    return batch;
  };
  await d.tick();
  assertEquals(env.woken, []);
  assertEquals(d.state.deliveries.length, 1, "czeka do końca okna");
  inner.pauseBatch = original;
  env.clock.now = iso("2026-12-12T20:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
});

Deno.test("demon (C1-2): po błędzie porcji z okna późniejsze wybudzenie czeka za nią – kolejność zachowana", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T17:00:00Z");
  env.clock.now = iso("2026-12-11T19:00:00Z");
  env.server.add(1, mail({ subject: "Pierwszy" }));
  await d.tick();
  env.clock.now = iso("2026-12-11T20:00:00Z");
  env.server.add(2, mail({ subject: "Drugi" }));
  await d.tick();
  assertEquals(d.state.deliveries.length, 2);
  // Koniec okna: porcja nie wychodzi; ponowienie dopiero za godzinę.
  env.wakeFails.value = true;
  env.clock.now = iso("2026-12-12T20:00:00Z");
  await d.tick();
  assertEquals(env.woken, []);
  for (const x of d.state.deliveries) x.next = env.clock.now + 60 * 60_000;
  env.wakeFails.value = false;
  // Nowe zdarzenie po oknie nie wyprzedza zebranych.
  env.server.add(3, mail({ subject: "Trzeci" }));
  later(env);
  await d.tick();
  assertEquals(env.woken, [], "późniejsze czeka za porcją");
  assertEquals(d.state.deliveries.length, 3);
  env.clock.now = iso("2026-12-12T21:00:00Z");
  await d.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[0].text, "zebrane w oknie ciszy (2)");
  assertStringIncludes(env.woken[0].text, "Pierwszy");
  assertStringIncludes(env.woken[0].text, "Drugi");
  assertStringIncludes(env.woken[1].text, "Trzeci");
  assertEquals(d.state.deliveries, []);
});

/** Pierwsza wysyłka zawodzi, kolejne przechodzą. */
function failOnce(env: Env) {
  env.wake = () => {
    env.wake = undefined;
    return Promise.reject(new Error("chwilowy błąd wysyłki"));
  };
}

Deno.test("demon (C1-2 b): należne ponowienie porcji z okna znów zawodzi – nowsze wybudzenie nie wychodzi w tym przebiegu", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T17:00:00Z");
  env.clock.now = iso("2026-12-11T19:00:00Z");
  env.server.add(1, mail({ subject: "Pierwszy" }));
  await d.tick();
  env.wakeFails.value = true;
  env.clock.now = iso("2026-12-12T20:00:00Z");
  await d.tick();
  assertEquals(env.woken, []);
  env.wakeFails.value = false;
  // Nowe zdarzenie po oknie, zebrane przed terminem ponowienia porcji.
  const retry = d.state.deliveries[0].next;
  env.server.add(2, mail({ subject: "Drugi" }));
  d.state.watches["alfa/maile"].next = env.clock.now;
  await d.tick();
  assert(env.clock.now < retry);
  assertEquals(d.state.deliveries.length, 2);
  assertEquals(env.woken, []);
  // Ponowienie należne i znów zawodzi; nowsze też należne.
  env.clock.now = retry;
  d.state.watches["alfa/maile"].next = retry + 60 * 60_000;
  failOnce(env);
  await d.tick();
  assertEquals(env.woken, [], "nowsze czeka za niedoręczonym");
  assertEquals(d.state.deliveries.length, 2, env.logs.join("\n"));
  env.clock.now = d.state.deliveries[0].next;
  await d.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[0].text, "Pierwszy");
  assertStringIncludes(env.woken[1].text, "Drugi");
});

Deno.test("demon (C1-2 b): trzy wpisy z okna, porcja dzielona – po błędzie pierwszej reszta nie wychodzi przed nią", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T17:00:00Z");
  for (let i = 1; i <= 3; i++) {
    env.clock.now = iso(`2026-12-11T19:0${i}:00Z`);
    env.server.add(i, mail({ subject: `Mail ${i}` }));
    await d.tick();
  }
  assertEquals(d.state.deliveries.length, 3);
  const ids = d.state.deliveries.map((x) => x.id);
  // Pierwszy wpis na pełny limit: wychodzi osobno, dwa pozostałe razem.
  const first = d.state.deliveries[0];
  first.text = `Dostawa: ${first.id}\n`.padEnd(WAKE_CHARS, "x");
  for (const x of d.state.deliveries.slice(1)) {
    x.text = `Dostawa: ${x.id}\n`.padEnd(BATCH_CHARS - WAKE_CHARS, "y");
  }
  env.clock.now = iso("2026-12-12T20:00:00Z");
  failOnce(env);
  await d.tick();
  assertEquals(env.woken, [], env.logs.join("\n"));
  assertEquals(d.state.deliveries.length, 3);
  env.clock.now = d.state.deliveries[0].next;
  await d.tick();
  assertEquals(d.state.deliveries, []);
  assertStringIncludes(env.woken[0].text, ids[0]);
  for (const id of ids) {
    assertEquals(env.woken.filter((w) => w.text.includes(id)).length, 1, id);
  }
});

Deno.test("demon (C1-3): porcja z okna mieści się w limicie razem z nagłówkiem i separatorami", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T17:00:00Z");
  for (let i = 1; i <= 4; i++) {
    env.clock.now = iso(`2026-12-11T19:0${i}:00Z`);
    env.server.add(i, mail({ subject: `Mail ${i}` }));
    await d.tick();
  }
  assertEquals(d.state.deliveries.length, 4);
  // Każde wybudzenie na pełny limit pojedynczego: trzy razem z nagłówkiem
  // i separatorami przekroczyłyby limit porcji.
  const ids = d.state.deliveries.map((x) => x.id);
  for (const x of d.state.deliveries) {
    x.text = `Dostawa: ${x.id}\n`.padEnd(WAKE_CHARS, "x");
  }
  env.clock.now = iso("2026-12-12T20:00:00Z");
  await d.tick();
  assertEquals(d.state.deliveries, []);
  assertEquals(env.woken.length, 2);
  for (const w of env.woken) {
    assert(w.text.length <= BATCH_CHARS, `${w.text.length} > ${BATCH_CHARS}`);
  }
  for (const id of ids) {
    assertEquals(env.woken.filter((w) => w.text.includes(id)).length, 1, id);
  }
});

Deno.test("demon (cisza): błąd obliczenia okien w trakcie pracy – wybudzenia czekają, wpis w dzienniku raz", async () => {
  const env = await setup();
  const d = await paused(env, "2026-12-11T10:00:00Z");
  const watch = d.current("alfa/maile")!;
  // Strefa, której Intl nie zna (konfiguracja by jej nie przepuściła).
  watch.pauses = [{
    zone: "Mars/Olympus",
    from: { day: 5, minute: 0 },
    to: { day: 6, minute: 0 },
  }];
  env.server.add(1, mail({}));
  later(env);
  await d.tick();
  later(env);
  await d.tick();
  assertEquals(env.woken, []);
  assertEquals(d.state.deliveries.length, 1, "czeka, nie przepada");
  assertEquals(
    env.logs.filter((l) => l.includes("nie obliczono okna ciszy")).length,
    1,
    env.logs.join("\n"),
  );
  // Po naprawie (np. nowa konfiguracja) wybudzenie wychodzi.
  watch.pauses = undefined;
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
});

Deno.test("demon (C3-1): odrzucony wynik oceny pierwszego wpisu wstrzymuje dalsze wpisy czujki – kolejność zachowana", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const path = `${env.bots}/alfa/czujki.toml`;
  const base = LIMITS(cache, LIMITS_BETA).replace(
    'waznosc = "15m"',
    'waznosc = "2h"',
  );
  await Deno.writeTextFile(path, base);
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache, true);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2, true);
  assertEquals(d.state.deliveries.length, 2, env.logs.join("\n"));
  const order = d.state.deliveries.map((x) => x.id);
  env.wakeFails.value = false;
  for (const x of d.state.deliveries) x.next = env.clock.now;
  // Ocena pierwszego wpisu wstrzymana; w tym czasie zmienia się tylko wątek.
  const held = hold(d, "revalidate");
  const run = d.tick();
  await held.reached;
  await Deno.writeTextFile(
    path,
    base.replace('watek = "bot-limity"', 'watek = "bot-limity-2"'),
  );
  held.release();
  await run;
  assertEquals(env.woken, [], "drugi nie wyprzedza pierwszego");
  assertEquals(d.state.deliveries.map((x) => x.id), order);
  await d.tick();
  assertEquals(
    env.woken.map((w) => [w.thread, w.text.match(/Dostawa: (\S+)/)![1]]),
    order.map((id) => ["bot-limity-2", id]),
    env.logs.join("\n"),
  );
});

Deno.test("demon (C1-1, C2-1, runda 4): brak pliku w nowszym odczycie unieważnia starszy – sprawdzenie przed wysyłką nie przechodzi", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const path = `${env.bots}/alfa/czujki.toml`;
  const base = LIMITS(cache);
  await Deno.writeTextFile(path, base);
  const d = await env.daemon();
  await d.tick();
  const inner = d as unknown as { fresh(bot: string): Promise<number | null> };
  // Sprawdzenie przed wysyłką odczytuje starą treść, ale kończy później.
  const read = Deno.readTextFile;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  // deno-lint-ignore no-explicit-any
  (Deno as any).readTextFile = async (...args: Parameters<typeof read>) => {
    if (String(args[0]) !== path) return read(...args);
    // deno-lint-ignore no-explicit-any
    (Deno as any).readTextFile = read;
    const text = await read(...args);
    entered();
    await gate;
    return text;
  };
  let ok: boolean;
  try {
    const slow = inner.fresh("alfa");
    await reached;
    // Równoległy odczyt zastaje chwilowy brak pliku, potem pojawia się nowy
    // (inny wątek, trwające okno ciszy).
    await Deno.remove(path);
    assertEquals(await inner.fresh("alfa"), null);
    await Deno.writeTextFile(
      path,
      THURSDAY_PAUSE("00:00", "23:00") +
        base.replace('watek = "bot-limity"', 'watek = "bot-limity-2"'),
    );
    release();
    ok = (await slow) !== null;
  } finally {
    // deno-lint-ignore no-explicit-any
    (Deno as any).readTextFile = read;
  }
  assertEquals(ok, false, "starszy odczyt niczego nie potwierdza");
  // Nowszy poprawny odczyt: nowa konfiguracja.
  assert((await inner.fresh("alfa")) !== null);
  assertEquals(d.current(LIMITS_ID)!.thread, "bot-limity-2");
  assert(d.pausedUntil(d.current(LIMITS_ID)!));
});

Deno.test("demon (C4-1): należny sygnał czekający na zapis nowej wersji wstrzymuje sygnały innych okien", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    LIMITS(cache, LIMITS_BETA).replace('waznosc = "15m"', 'waznosc = "2h"'),
  );
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache, true);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2, true);
  assertEquals(d.state.deliveries.length, 2, env.logs.join("\n"));
  const order = d.state.deliveries.map((x) => x.id);
  env.wakeFails.value = false;
  for (const x of d.state.deliveries) x.next = env.clock.now;
  const inner = d as unknown as {
    durable: Set<string>;
    deliver(): Promise<void>;
    persist(): Promise<boolean>;
  };
  // Próba A należna, ale jej (nowa) wersja nie jest jeszcze zapisana.
  const a = d.state.deliveries[0];
  inner.durable.delete(`${a.id}\u0000${a.version ?? ""}`);
  await inner.deliver();
  assertEquals(env.woken, [], "B nie wyprzedza A");
  await inner.persist();
  await inner.deliver();
  assertEquals(
    env.woken.map((w) => w.text.match(/Dostawa: (\S+)/)![1]),
    order,
    env.logs.join("\n"),
  );
});

Deno.test("demon (C5-1): nowszy odczyt w trakcie zapisu stanu po starszym – sprawdzenie przed wysyłką nie przechodzi", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  const path = `${env.bots}/alfa/czujki.toml`;
  const base = LIMITS(cache);
  await Deno.writeTextFile(path, base);
  const d = await env.daemon();
  await d.tick();
  const inner = d as unknown as {
    fresh(bot: string): Promise<number | null>;
    options: { store: { save(state: State): Promise<void> } };
  };
  // Starszy odczyt kończy się (zmieniona treść), ale zapis stanu po nim trwa.
  await Deno.writeTextFile(path, base + "\n# zmiana\n");
  const store = inner.options.store;
  const save = store.save.bind(store);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  store.save = async (state) => {
    store.save = save;
    entered();
    await gate;
    return save(state);
  };
  // Sprawdzenie przeszło: numer odczytu (wcześniej `true`).
  const passed = (x: unknown) => x !== null && x !== false;
  const slow = inner.fresh("alfa");
  await reached;
  // W tym czasie plik znika (równoległy odczyt to stwierdza), potem pojawia
  // się nowy: inny wątek, trwające okno ciszy.
  await Deno.remove(path);
  assert(!passed(await inner.fresh("alfa")));
  await Deno.writeTextFile(
    path,
    THURSDAY_PAUSE("00:00", "23:00") +
      base.replace('watek = "bot-limity"', 'watek = "bot-limity-2"'),
  );
  release();
  assert(!passed(await slow), "starszy odczyt niczego nie potwierdza");
  assert(passed(await inner.fresh("alfa")));
  assertEquals(d.current(LIMITS_ID)!.thread, "bot-limity-2");
});

Deno.test("demon (C5-2): sygnał z przyszłym ponowieniem zastąpiony w trakcie przebiegu należną, niezapisaną wersją – wstrzymuje inne okna", async () => {
  const env = await setup();
  const cache = `${env.dir}/cache`;
  await Deno.mkdir(cache);
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    LIMITS(cache, LIMITS_BETA).replace('waznosc = "15m"', 'waznosc = "2h"'),
  );
  const d = await env.daemon();
  await limitsWarmUp(env, d, cache, true);
  env.wakeFails.value = true;
  await limitsTick(env, d, cache, 11.2, true);
  assertEquals(d.state.deliveries.length, 2, env.logs.join("\n"));
  const order = d.state.deliveries.map((x) => x.id);
  env.wakeFails.value = false;
  const [a, b] = d.state.deliveries;
  a.next = env.clock.now + 60 * 60_000;
  b.next = env.clock.now;
  const inner = d as unknown as {
    deliver(): Promise<void>;
    deliverOne(x: Delivery): Promise<void>;
    persist(): Promise<boolean>;
  };
  await inner.persist();
  // Gdy przebieg dochodzi do A (przyszłe ponowienie), A zostaje zastąpione
  // nową wersją: należną, jeszcze niezapisaną.
  const one = inner.deliverOne.bind(d);
  inner.deliverOne = (x) => {
    if (x === a) {
      const i = d.state.deliveries.indexOf(a);
      d.state.deliveries[i] = {
        ...a,
        version: (a.version ?? 0) + 1,
        next: env.clock.now,
      };
    }
    return one(x);
  };
  await inner.deliver();
  assertEquals(env.woken, [], "B nie wyprzedza nowej wersji A");
  await inner.persist();
  await inner.deliver();
  assertEquals(
    env.woken.map((w) => w.text.match(/Dostawa: (\S+)/)![1]),
    order,
    env.logs.join("\n"),
  );
});

/** Zgłoszenia co 3 h za dnia, w szabat cisza; 2026-12-11 to piątek. */
const FORGEJO = (extra = "") => `
[[czujka]]
nazwa = "zgloszenia"
watek = "bot-alfa"
strefa = "UTC"
o = ["06:50", "09:50", "12:50", "15:50", "18:50"]
wiadomosc = "Przejrzyj zgłoszenia."

[czujka.cisza]
godziny = "06:00-21:00"
szabat = { szerokosc = 35.0, dlugosc = 33.0, margines = 10 }

[czujka.zrodlo]
typ = "forgejo"
konto = "przyklad.git"
repo = "przyklad/projekt"
${extra}
`;

async function forgejo(env: Env, now: string, extra = "") {
  env.clock.now = iso(now);
  await Deno.writeTextFile(`${env.bots}/alfa/czujki.toml`, FORGEJO(extra));
  const d = await env.daemon();
  await d.tick();
  return d;
}

Deno.test("demon: forgejo – nocne zgłoszenia i restart dają rano jedno wybudzenie z linkami, puste okno nie budzi", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-09T20:00:00Z");
  for (let n = 1; n <= 70; n++) env.forgejo.add(n);
  const d = await forgejo(env, "2026-12-09T23:00:00Z");
  const ws = d.state.watches["alfa/zgloszenia"];
  assert(ws.cursor !== null, "punkt ustalony od razu, także w ciszy");
  const asked = env.forgejo.requests.length;
  env.clock.now = iso("2026-12-10T01:00:00Z");
  env.forgejo.add(71, { title: "Nocne pierwsze" });
  await d.tick();
  env.clock.now = iso("2026-12-10T03:00:00Z");
  env.forgejo.add(72, { title: "Nocne drugie" });
  const again = await env.daemon();
  await again.tick();
  env.clock.now = iso("2026-12-10T06:49:00Z");
  await again.tick();
  assertEquals(env.woken, []);
  assertEquals(env.forgejo.requests.length, asked, "w nocy bez odczytu");
  env.clock.now = iso("2026-12-10T06:50:00Z");
  for (let i = 0; i < 3; i++) await again.tick();
  assertEquals(env.woken.length, 1);
  const text = env.woken[0].text;
  assertStringIncludes(text, "Nowe zgłoszenia: 2.");
  assertStringIncludes(text, "#71");
  assertStringIncludes(text, "Nocne drugie");
  assertStringIncludes(
    text,
    "https://git.example.com/przyklad/projekt/issues/72",
  );
  assert(!text.includes("#70"));
  // Puste okna: odczyt bez budzenia.
  for (const t of ["09:50", "12:50"]) {
    env.clock.now = iso(`2026-12-10T${t}:00Z`);
    await again.tick();
  }
  assertEquals(env.woken.length, 1);
  assertEquals(again.state.watches["alfa/zgloszenia"].failures, 0);
  const saved = await Deno.readTextFile(`${env.dir}/dane/stan.json`);
  assert(!(saved + env.logs.join("\n")).includes(GIT_TOKEN));
});

Deno.test("demon: forgejo – zaległa dostawa i ponowienie po błędzie czekają w nocy i w szabat", async () => {
  const env = await setup();
  env.clock.now = iso("2026-12-11T06:00:00Z");
  const d = await forgejo(env, "2026-12-11T07:00:00Z");
  // Piątek 12:50: odczyt się udaje, T3 nie działa do zachodu słońca.
  env.forgejo.add(1);
  env.wakeFails.value = true;
  env.clock.now = iso("2026-12-11T12:50:00Z");
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  env.forgejo.add(2);
  const asked = env.forgejo.requests.length;
  for (
    const t of [
      "2026-12-11T15:50:00Z",
      "2026-12-12T03:00:00Z",
      "2026-12-12T09:50:00Z",
    ]
  ) {
    env.clock.now = iso(t);
    const again = await env.daemon();
    await again.tick();
    assertEquals(env.woken, [], t);
  }
  assertEquals(env.forgejo.requests.length, asked, "w szabat bez odczytu");
  // Sobota po zachodzie: zaległa dostawa i nowe zgłoszenie, potem spokój.
  env.clock.now = iso("2026-12-12T18:50:00Z");
  const last = await env.daemon();
  for (let i = 0; i < 3; i++) await last.tick();
  const all = env.woken.map((w) => w.text).join("\n");
  assertStringIncludes(all, "#1");
  assertStringIncludes(all, "#2");
  const count = env.woken.length;
  env.clock.now = iso("2026-12-13T09:50:00Z");
  await last.tick();
  assertEquals(env.woken.length, count);
  assertEquals(last.state.deliveries, []);
});

Deno.test("demon: forgejo – awaria serwera o terminie: ponowienie tego samego dnia, nic nie ginie", async () => {
  const env = await setup();
  const d = await forgejo(env, "2026-12-10T06:10:00Z");
  env.forgejo.add(1);
  env.forgejo.intercept = () => new Response(GIT_TOKEN, { status: 502 });
  env.clock.now = iso("2026-12-10T06:50:00Z");
  await d.tick();
  assertEquals(env.woken, []);
  assertEquals(d.state.watches["alfa/zgloszenia"].failures, 1);
  env.forgejo.intercept = undefined;
  env.clock.now = iso("2026-12-10T07:30:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "#1");
});

Deno.test("demon: forgejo – utrata stanu: uwaga i nadrobienie, potem zwykły tryb", async () => {
  const env = await setup();
  await forgejo(env, "2026-12-10T06:10:00Z", "zmiany = true");
  env.clock.now = iso("2026-12-10T07:00:00Z");
  env.forgejo.add(1);
  for (const f of ["stan.json", "stan.prev.json"]) {
    await Deno.writeTextFile(`${env.dir}/dane/${f}`, "{zepsute");
  }
  await Deno.writeTextFile(
    `${env.dir}/dane/odzyskiwanie.json`,
    JSON.stringify({ since: "2026-12-09T09:50:00Z" }),
  );
  env.clock.now = iso("2026-12-10T09:50:00Z");
  const d = await env.daemon();
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "Ciągłość przerwana");
  assertStringIncludes(env.woken[0].text, "#1");
  env.clock.now = iso("2026-12-10T12:50:00Z");
  await d.tick();
  assertEquals(env.woken.length, 1);
});

const sabbathSunset = (day: number) =>
  sunsetUtc(2026, 12, day, { latitude: 50, longitude: 20 });

Deno.test("demon: dwa niezależne terminy szabatu, start tuż przed, restart i kolejny tydzień", async () => {
  const env = await setup();
  const fri = sabbathSunset(11) - 30 * 60_000;
  const sat = sabbathSunset(12) + 30 * 60_000;
  env.clock.now = fri - 1;
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    sabbathWatch("poczatek", -30) + sabbathWatch("koniec", 30),
  );
  let d = await env.daemon();
  await d.tick();
  assertEquals(d.state.watches["alfa/poczatek"].next, fri);
  assertEquals(d.state.watches["alfa/koniec"].next, sat);
  assertEquals(env.woken, []);
  env.clock.now = fri;
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "Odnotuj poczatek.");
  assertStringIncludes(env.woken[0].text, "zachod: «2026-12-11");
  assertStringIncludes(env.woken[0].text, "przesuniecie: «-30 min»");
  d = await env.daemon();
  later(env, 5_000);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertEquals(
    d.state.watches["alfa/poczatek"].next,
    sabbathSunset(18) - 30 * 60_000,
  );
  env.clock.now = sat - 1;
  await d.tick();
  assertEquals(env.woken.length, 1);
  // Postój obejmujący termin, wznowienie jeszcze w minucie terminu.
  d = await env.daemon();
  env.clock.now = sat + 1_000;
  await d.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[1].text, "Odnotuj koniec.");
  assertStringIncludes(env.woken[1].text, "przesuniecie: «+30 min»");
  env.clock.now = sabbathSunset(18) - 30 * 60_000 + 5_000;
  await d.tick();
  assertEquals(env.woken.length, 3);
  assertEquals(d.state.deliveries, []);
});

Deno.test("demon: szabat od dodania, po długim postoju tylko aktualny termin", async () => {
  const env = await setup();
  const file = `${env.bots}/alfa/czujki.toml`;
  await Deno.writeTextFile(file, sabbathWatch());
  const d = await env.daemon();
  env.clock.now = sabbathSunset(4) + 1;
  await d.tick();
  assertEquals(env.woken, []);
  assertEquals(d.state.watches["alfa/poczatek"].next, sabbathSunset(11));
  // Dwa tygodnie postoju, termin sprzed minuty jeszcze ważny.
  env.clock.now = sabbathSunset(18) + 60_000;
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "zachod: «2026-12-18");
  env.clock.now = sabbathSunset(25) + 15 * 60_000;
  await d.tick();
  assertEquals(env.woken.length, 1);
});

Deno.test("demon: szabat respektuje ciszę czujki i dziedziczone okno, zaległe wybudzenie wygasa", async () => {
  const env = await setup();
  const d = await env.daemon();
  const file = `${env.bots}/alfa/czujki.toml`;
  const window = `
[[okno_ciszy]]
strefa = "Europe/Warsaw"
szerokosc = 50.0
dlugosc = 20.0
od = { dzien = "pt", zachod = -30 }
do = { dzien = "sb", zachod = 5 }
`;
  await Deno.writeTextFile(
    file,
    window + sabbathWatch("poczatek", -30) + sabbathWatch("koniec"),
  );
  env.clock.now = sabbathSunset(11) - 31 * 60_000;
  await d.tick();
  later(env, 60_000);
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  assertEquals(env.woken, []);
  env.clock.now = sabbathSunset(12);
  await d.tick();
  assertEquals(env.woken, []);
  later(env, 5 * 60_000);
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertStringIncludes(env.woken[0].text, "Odnotuj koniec.");
  assertEquals(d.state.deliveries, []);
  await Deno.writeTextFile(
    file,
    sabbathWatch() + `
[czujka.cisza]
szabat = { szerokosc = 50.0, dlugosc = 20.0 }
`,
  );
  await d.tick();
  env.clock.now = sabbathSunset(18);
  await d.tick();
  assertEquals(d.state.watches["alfa/poczatek"].next, sabbathSunset(18));
  assertEquals(d.state.deliveries, []);
  env.clock.now = sabbathSunset(19) + 11 * 60_000;
  await d.tick();
  assertEquals(env.woken.length, 1);
  assertEquals(d.state.watches["alfa/poczatek"].next, sabbathSunset(25));
});

Deno.test("demon: szabat, awaria T3 i restart – przypomnienie wygasa najpóźniej o zachodzie", async () => {
  const env = await setup();
  const file = `${env.bots}/alfa/czujki.toml`;
  await Deno.writeTextFile(file, sabbathWatch("poczatek", -5));
  env.clock.now = sabbathSunset(11) - 5 * 60_000;
  env.wakeFails.value = true;
  let d = await env.daemon();
  await d.tick();
  assertEquals(d.state.deliveries[0].attempts, 1);
  assertEquals(d.state.deliveries[0].expires, sabbathSunset(11));
  env.wakeFails.value = false;
  env.clock.now = sabbathSunset(11);
  d = await env.daemon();
  await d.tick();
  assertEquals(env.woken, []);
  assertEquals(d.state.deliveries, []);
  // Zmiana planu również unieważnia wybudzenie oczekujące na dostawę.
  env.clock.now = sabbathSunset(18) - 5 * 60_000;
  env.wakeFails.value = true;
  await d.tick();
  assertEquals(d.state.deliveries.length, 1);
  env.wakeFails.value = false;
  await Deno.writeTextFile(file, sabbathWatch("poczatek", 5));
  later(env, 30_000);
  await d.tick();
  assertEquals(env.woken, []);
  assertEquals(d.state.deliveries, []);
  assertEquals(
    d.state.watches["alfa/poczatek"].next,
    sabbathSunset(18) + 5 * 60_000,
  );
});
