import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { backoff, Daemon, ITEM_LIMIT } from "./daemon.ts";
import { flotaSecrets } from "./secrets.ts";
import { StateStore } from "./state.ts";
import { fakeConfigScript, FakeImap, mail } from "./testing/fakes.ts";
import type { Deps } from "./config.ts";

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
  woken: { thread: string; text: string }[];
  logs: string[];
  clock: { now: number };
  wakeFails: { value: boolean };
  jev: { status: number };
  daemon: () => Promise<Daemon>;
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
  });
  const server = new FakeImap();
  const env: Env = {
    dir,
    bots,
    server,
    woken: [],
    logs: [],
    clock: { now: 1_000_000 },
    wakeFails: { value: false },
    jev: { status: 200 },
    daemon: async () => {
      const deps: Deps = {
        secret: flotaSecrets(configTs),
        connect: () => Promise.resolve(server.conn()),
        sleep: () => Promise.resolve(),
        now: () => env.clock.now,
        fetch: () =>
          Promise.resolve(
            env.jev.status === 200
              ? Response.json({ answers: { match: { noul: 0.9 } } })
              : new Response("", { status: env.jev.status }),
          ),
      };
      let n = 0;
      const d = new Daemon({
        botsDir: bots,
        store: new StateStore(`${dir}/dane`),
        wake: (thread, text) => {
          if (env.wakeFails.value) {
            return Promise.reject(new Error("serwer T3 nie działa"));
          }
          env.woken.push({ thread, text });
          return Promise.resolve();
        },
        deps,
        now: () => env.clock.now,
        log: (line) => env.logs.push(line),
        newId: () => `id${++n}`,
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
  env.server.add(2, mail({ subject: "Pierwszy" }));
  env.server.add(3, mail({ subject: "Drugi" }));
  await d.tick();
  assertEquals(env.woken, [], "jeszcze przed terminem");
  later(env);
  await d.tick();
  assertEquals(env.woken.length, 1);
  const { thread, text } = env.woken[0];
  assertEquals(thread, "bot-alfa");
  assertStringIncludes(text, "[czujka] alfa/maile\nDostawa: id1");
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

Deno.test("demon: błąd źródła z backoffem; sekrety nie trafiają do logu ani stanu", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  // Serwer odrzuca logowanie i echo hasła w komunikacie byłoby wyciekiem: sprawdzamy redakcję.
  const original = env.server.conn.bind(env.server);
  env.server.conn = () => {
    const c = original();
    return {
      ...c,
      read: () => Promise.reject(new Error(`zerwane przy ${PASSWORD}`)),
    };
  };
  await d.tick();
  const ws = d.state.watches["alfa/maile"];
  assertEquals(ws.failures, 1);
  assertEquals(ws.next, env.clock.now + backoff(1));
  assertStringIncludes(ws.error!, "zerwane przy ***");
  later(env);
  await d.tick();
  assertEquals(d.state.watches["alfa/maile"].failures, 2);
  const stateText = await Deno.readTextFile(`${env.dir}/dane/stan.json`);
  for (const text of [stateText, env.logs.join("\n")]) {
    assert(!text.includes(PASSWORD));
    assert(!text.includes("klucz-jev-abc"));
  }
});

Deno.test("demon: więcej niż limit – kolejna porcja od razu w następnym tyknięciu", async () => {
  const env = await setup();
  await Deno.writeTextFile(
    `${env.bots}/alfa/czujki.toml`,
    FILE("maile", "bot-alfa"),
  );
  const d = await env.daemon();
  await d.tick();
  for (let uid = 1; uid <= ITEM_LIMIT + 3; uid++) {
    env.server.add(uid, mail({ subject: `M${uid}` }));
  }
  later(env);
  await d.tick();
  later(env, 5_000);
  await d.tick();
  assertEquals(env.woken.length, 2);
  assertStringIncludes(env.woken[1].text, `UID ${ITEM_LIMIT + 3}`);
});

Deno.test("backoff rośnie do 30 min", () => {
  assertEquals(backoff(1), 60_000);
  assertEquals(backoff(3), 240_000);
  assertEquals(backoff(20), 1_800_000);
});
