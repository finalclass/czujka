import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { installedEndpoints } from "./install.ts";
import { main, wakeFrom } from "./main.ts";
import { parseBot } from "./config.ts";
import { pausedAt } from "./okna_ciszy.ts";
import { quietState } from "./czas.ts";
import { StateStore } from "./state.ts";
import { pin, pinnedPaths } from "./pinned.ts";
import { sabbathWatch, t3Cli, t3Wrapped } from "./testing/fakes.ts";

const TOML = `
[[czujka]]
nazwa = "maile"
watek = "bot-alfa"
co = "5m"
wiadomosc = "Sprawdź nowe maile."

[czujka.zrodlo]
typ = "poczta"
konto = "przyklad.mail"
`;

const CONFIG = `#!/bin/sh
case "$1" in
  przyklad.mail.imap_host) echo imap.example.com ;;
  przyklad.mail.imap_port) echo 993 ;;
  *) echo x ;;
esac
`;

async function withEnv<T>(
  vars: Record<string, string>,
  fn: () => Promise<T>,
): Promise<T> {
  const old = Object.fromEntries(
    Object.keys(vars).map((k) => [k, Deno.env.get(k)]),
  );
  for (const [k, v] of Object.entries(vars)) Deno.env.set(k, v);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

function unit(net: string): string {
  return `[Service]\nExecStart=/opt/deno run --allow-net=${net} main.ts demon\n`;
}

Deno.test("installedEndpoints: lista z --allow-net albo brak usługi", async () => {
  const dir = await Deno.makeTempDir();
  assertEquals(await installedEndpoints(`${dir}/brak.service`), undefined);
  await Deno.writeTextFile(`${dir}/a.service`, unit("a:443,b.example:993"));
  assertEquals(await installedEndpoints(`${dir}/a.service`), [
    "a:443",
    "b.example:993",
  ]);
});

Deno.test("sprawdz: ostrzega, gdy serwera konta nie ma w uprawnieniach usługi", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/czujki.toml`, TOML);
  await Deno.writeTextFile(`${dir}/config.ts`, CONFIG, { mode: 0o755 });
  const env = {
    CZUJKA_JEDNOSTKA: `${dir}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${dir}/config.ts`,
  };
  const args = ["sprawdz", `${dir}/czujki.toml`, "--bez-t3"];
  await Deno.writeTextFile(env.CZUJKA_JEDNOSTKA, unit("api.typesafe.ai:443"));
  assertEquals(await withEnv(env, () => main(args)), 1);
  await Deno.writeTextFile(
    env.CZUJKA_JEDNOSTKA,
    unit("api.typesafe.ai:443,imap.example.com:993"),
  );
  assertEquals(await withEnv(env, () => main(args)), 0);
  // Zły port w config.toml: błąd wyliczenia adresu, nie ciche „w porządku”.
  await Deno.writeTextFile(
    env.CZUJKA_FLOTA_CONFIG_TS,
    CONFIG.replace("echo 993", "echo 99999"),
    { mode: 0o755 },
  );
  assertEquals(await withEnv(env, () => main(args)), 1);
});

Deno.test("porzuc: tylko przy zatrzymanym demonie, usuwa wskazane wybudzenie", async () => {
  const dir = await Deno.makeTempDir();
  const store = new StateStore(dir);
  const state = await store.load();
  const delivery = {
    id: "abc",
    watch: "alfa/maile",
    text: "x",
    created: 0,
    attempts: 3,
    next: 0,
  };
  state.deliveries.push(delivery, { ...delivery, id: "def" });
  await store.save(state);
  const env = { CZUJKA_DANE: dir };
  const lock = await Deno.open(`${dir}/czujka.lock`, {
    create: true,
    write: true,
  });
  await lock.lock(true);
  try {
    await assertRejects(
      () => withEnv(env, () => main(["porzuc", "abc"])),
      Error,
      "Demon działa",
    );
  } finally {
    await lock.unlock();
    lock.close();
  }
  assertEquals((await store.load(false)).deliveries.length, 2);
  assertEquals(await withEnv(env, () => main(["porzuc", "abc"])), 0);
  assertEquals((await store.load(false)).deliveries.map((d) => d.id), ["def"]);
});

const NEW_TOML = `
[[czujka]]
nazwa = "czat"
watek = "bot-alfa"
o = ["pn-pt 07:00", "13:00"]
strefa = "UTC"
wiadomosc = "Sprawdź czat."

[czujka.zrodlo]
typ = "zulip"
konto = "przyklad.zulip"
kanal = "kanal-testowy"

[czujka.cisza]
godziny = "00:00-00:01"

[[czujka]]
nazwa = "zadania"
watek = "bot-alfa"
co = "1h"
wiadomosc = "Zajmij się zadaniami."

[czujka.zrodlo]
typ = "plik"
sciezka = "zadania.md"
`;

const ZULIP_CONFIG = `#!/bin/sh
case "$1" in
  przyklad.zulip.site) echo https://czat.example.com ;;
  *) echo x ;;
esac
`;

async function captured(fn: () => Promise<number>) {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    return { code: await fn(), out: lines.join("\n") };
  } finally {
    console.log = log;
  }
}

Deno.test("sprawdz i status: zulip, plik, harmonogram i cisza", async () => {
  const root = await Deno.makeTempDir();
  const bot = `${root}/boty/alfa`;
  await Deno.mkdir(bot, { recursive: true });
  await Deno.mkdir(`${root}/dane`);
  await Deno.writeTextFile(`${bot}/czujki.toml`, NEW_TOML);
  await Deno.writeTextFile(`${root}/config.ts`, ZULIP_CONFIG, { mode: 0o755 });
  const env = {
    CZUJKA_JEDNOSTKA: `${root}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${root}/config.ts`,
    CZUJKA_BOTY: `${root}/boty`,
    CZUJKA_DANE: `${root}/dane`,
  };
  const args = ["sprawdz", `${bot}/czujki.toml`, "--bez-t3"];
  await Deno.writeTextFile(env.CZUJKA_JEDNOSTKA, unit("api.typesafe.ai:443"));
  let run = await captured(() => withEnv(env, () => main(args)));
  assertEquals(run.code, 1);
  assertStringIncludes(run.out, "nie jest w uprawnieniach");
  await Deno.writeTextFile(
    env.CZUJKA_JEDNOSTKA,
    unit("api.typesafe.ai:443,czat.example.com:443"),
  );
  run = await captured(() => withEnv(env, () => main(args)));
  assertEquals(run.code, 0);
  assertStringIncludes(run.out, "ok    klucz przyklad.zulip.api_key");
  assertStringIncludes(
    run.out,
    "plan: o 07:00 pn,wt,śr,cz,pt; 13:00 codziennie (UTC)",
  );
  assertStringIncludes(run.out, "okno: aktywna 00:00–00:01 codziennie (UTC)");
  assertStringIncludes(run.out, "pliku jeszcze nie ma");
  // Plik przez dowiązanie poza katalog bota: błąd.
  await Deno.writeTextFile(`${root}/tajne.md`, "- [ ] x\n");
  await Deno.symlink(`${root}/tajne.md`, `${bot}/zadania.md`);
  run = await captured(() => withEnv(env, () => main(args)));
  assertEquals(run.code, 1);
  assertStringIncludes(run.out, "poza katalog bota");

  run = await captured(() => withEnv(env, () => main(["status"])));
  assertEquals(run.code, 0);
  assertStringIncludes(run.out, "alfa/czat");
  assertStringIncludes(run.out, "plan: co 3600s");
  const minute = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  if (minute >= 1) {
    assertStringIncludes(run.out, "W CISZY (poza godzinami) do ");
  }
});

Deno.test("sprawdz, test i status: błąd jednej czujki pokazany, pozostałe z pliku działają (R1-1)", async () => {
  const root = await Deno.makeTempDir();
  const bot = `${root}/boty/alfa`;
  await Deno.mkdir(bot, { recursive: true });
  await Deno.mkdir(`${root}/dane`);
  await Deno.writeTextFile(
    `${bot}/czujki.toml`,
    NEW_TOML.replace(
      'godziny = "00:00-00:01"',
      `godziny = "10:00-12:00"
dni = "sb"
szabat = { szerokosc = 48.0, dlugosc = 10.0 }`,
    ),
  );
  await Deno.writeTextFile(`${root}/config.ts`, ZULIP_CONFIG, { mode: 0o755 });
  const env = {
    CZUJKA_JEDNOSTKA: `${root}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${root}/config.ts`,
    CZUJKA_BOTY: `${root}/boty`,
    CZUJKA_DANE: `${root}/dane`,
  };
  await Deno.writeTextFile(
    env.CZUJKA_JEDNOSTKA,
    unit("api.typesafe.ai:443,czat.example.com:443"),
  );
  let run = await captured(() =>
    withEnv(env, () => main(["sprawdz", `${bot}/czujki.toml`, "--bez-t3"]))
  );
  assertEquals(run.code, 1);
  assertStringIncludes(
    run.out,
    "alfa/czat: BŁĄD (czujka wstrzymana) czujka #1",
  );
  assertStringIncludes(run.out, "ani chwili aktywności");
  assertStringIncludes(run.out, "alfa/zadania: plik");
  assertStringIncludes(run.out, "Problemów: 1.");

  await assertRejects(
    () =>
      withEnv(
        env,
        () => main(["test", `${bot}/czujki.toml`, "--czujka", "czat"]),
      ),
    Error,
    "ani chwili aktywności",
  );

  run = await captured(() => withEnv(env, () => main(["status"])));
  assertEquals(run.code, 0);
  assertStringIncludes(run.out, "alfa/czat\n  BŁĄD czujki (wstrzymana): ");
  assertStringIncludes(run.out, "alfa/zadania\n  plik");
});

Deno.test("sprawdz (U-2): czujka ze srodowisko wymaga osobnego polecenia T3 z --environment", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${dir}/czujki.toml`,
    TOML.replace(
      'watek = "bot-alfa"',
      'watek = "bot-alfa"\nsrodowisko = "srodowisko-1"',
    ),
  );
  await Deno.writeTextFile(`${dir}/config.ts`, CONFIG, { mode: 0o755 });
  const calls = `${dir}/wywolania`;
  const fake = async (name: string, body: string) => {
    await Deno.writeTextFile(
      `${dir}/${name}`,
      `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`,
      { mode: 0o755 },
    );
    return `${dir}/${name}`;
  };
  const local = await fake("t3", "exit 0");
  const remote = (help: string) =>
    fake(
      "t3-srodowiska",
      `case "$1 $2" in
  "environment list") echo '[{"environmentId":"srodowisko-1"}]' ;;
  "thread send") echo '${help}' ;;
esac`,
    );
  await remote("Usage: t3 thread send <thread> <text>");
  const env = {
    CZUJKA_JEDNOSTKA: `${dir}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${dir}/config.ts`,
    CZUJKA_T3: local,
    CZUJKA_T3_SRODOWISKA: "",
  };
  const service = (extra = "") =>
    Deno.writeTextFile(
      env.CZUJKA_JEDNOSTKA,
      `[Service]\n${extra}ExecStart=/opt/deno run --allow-net=api.typesafe.ai:443,imap.example.com:993 main.ts demon\n`,
    );
  await service();
  const file = `${dir}/czujki.toml`;
  const sprawdz = (vars: Record<string, string>, ...extra: string[]) =>
    captured(() =>
      withEnv({ ...env, ...vars }, () => main(["sprawdz", file, ...extra]))
    );
  // Brak zmiennej: czytelny błąd (nawet z --bez-t3).
  let run = await sprawdz({}, "--bez-t3");
  assertEquals(run.code, 1);
  assertStringIncludes(run.out, "nie ustawiono CZUJKA_T3_SRODOWISKA");
  // Zmienna ustawiona, ale usługa jej nie ma i polecenie nie zna flagi.
  run = await sprawdz({ CZUJKA_T3_SRODOWISKA: `${dir}/t3-srodowiska` });
  assertEquals(run.code, 1);
  assertStringIncludes(
    run.out,
    "zainstalowana usługa nie ma CZUJKA_T3_SRODOWISKA",
  );
  assertStringIncludes(run.out, "thread send nie zna --environment");
  // Usługa z tym poleceniem, flaga jest: w porządku – także gdy zmienną
  // zna tylko usługa.
  await remote(
    "Usage: t3 thread send [--environment <id>] [--no-answer] <thread> <text>",
  );
  await service(`Environment=CZUJKA_T3_SRODOWISKA=${dir}/t3-srodowiska\n`);
  for (const value of [`${dir}/t3-srodowiska`, ""]) {
    run = await sprawdz({ CZUJKA_T3_SRODOWISKA: value });
    assertEquals(run.code, 0, run.out);
    assertStringIncludes(run.out, "ok    środowisko srodowisko-1 połączone");
    assertStringIncludes(
      run.out,
      "ok    CZUJKA_T3_SRODOWISKA: thread send zna --environment",
    );
  }
  const log = await Deno.readTextFile(calls);
  assert(!log.includes(`t3 `), `zwykłe polecenie T3 wołane: ${log}`);
  assert(!log.includes("thread send bot-alfa"), "nic nie wysłano");
});

Deno.test("sprawdz (--no-answer): bez bezpiecznej wysyłki błąd, niczego nie wysyła", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/czujki.toml`, TOML);
  await Deno.writeTextFile(`${dir}/config.ts`, CONFIG, { mode: 0o755 });
  await Deno.writeTextFile(
    `${dir}/czujka.service`,
    unit("api.typesafe.ai:443,imap.example.com:993"),
  );
  const t3 = (version: string, flag: boolean, name = "t3") =>
    t3Cli(dir, name, { version, flag, answers: true });
  const sprawdz = (remote = "") =>
    captured(() =>
      withEnv({
        CZUJKA_JEDNOSTKA: `${dir}/czujka.service`,
        CZUJKA_FLOTA_CONFIG_TS: `${dir}/config.ts`,
        CZUJKA_T3: `${dir}/t3`,
        CZUJKA_T3_SRODOWISKA: remote,
        CZUJKA_DANE: `${dir}/dane`,
      }, () => main(["sprawdz", `${dir}/czujki.toml`]))
    );
  // Wysyłki (poza `thread show` i pomocą) atrapa zapisałaby w `wywolania`.
  const old = await t3Wrapped(dir, "t3", { version: "0.1.13", flag: false });
  let run = await sprawdz();
  assertEquals(run.code, 1, "stare T3 bez przypiętej kopii");
  assertStringIncludes(run.out, "kopię robi `czujka-botow instaluj`");
  const copy = pinnedPaths(`${dir}/dane`).t3;
  assertEquals(await pin(old, copy), true);
  run = await sprawdz();
  assertEquals(run.code, 0, run.out);
  assertStringIncludes(run.out, "ta wersja T3 nie odpowiada na pytania");
  await t3("0.1.16", true);
  run = await sprawdz();
  assertEquals(run.code, 0, run.out);
  assertStringIncludes(run.out, "ok    thread send zna --no-answer");
  await t3("0.1.16", false);
  await Deno.remove(copy);
  run = await sprawdz();
  assertEquals(run.code, 1);
  assertStringIncludes(run.out, "nie zna --no-answer");
  run = await sprawdz(await t3("0.1.16", true, "t3-fork"));
  assertEquals(run.code, 0, run.out);
  assertStringIncludes(run.out, "t3-fork)");
  const calls = (await Deno.readTextFile(`${dir}/wywolania`)).split("\n");
  assert(
    calls.every((c) => !c.includes("thread send") || c.endsWith("--help")),
    calls.join("\n"),
  );
});

Deno.test("status (--no-answer): wybudzenie czekające na odpowiedź użytkownika opisane wprost", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/boty`);
  const store = new StateStore(`${dir}/dane`);
  const state = await store.load();
  state.deliveries.push({
    id: "abc",
    watch: "alfa/maile",
    text: "x",
    created: 0,
    attempts: 0,
    next: 600_000,
    awaitsAnswer: 60_000,
  });
  await store.save(state);
  const run = await captured(() =>
    withEnv(
      { CZUJKA_DANE: `${dir}/dane`, CZUJKA_BOTY: `${dir}/boty` },
      () => main(["status"]),
    )
  );
  assertEquals(run.code, 0);
  assertStringIncludes(
    run.out,
    "wątek od 1970-01-01T00:01:00.000Z czeka na odpowiedź użytkownika na pytanie; nic nie wysłano, to nie awaria",
  );
});

Deno.test("test --cisza-na i sprawdz: granice okien ciszy bez wysyłki", async () => {
  const root = await Deno.makeTempDir();
  const bot = `${root}/boty/alfa`;
  await Deno.mkdir(bot, { recursive: true });
  await Deno.mkdir(`${root}/dane`);
  await Deno.writeTextFile(
    `${bot}/czujki.toml`,
    `[[okno_ciszy]]
strefa = "UTC"
od = { dzien = "pt", godzina = "18:00" }
do = { dzien = "sb", godzina = "20:00" }

[[czujka]]
nazwa = "zadania"
watek = "bot-alfa"
co = "5m"

[czujka.zrodlo]
typ = "plik"
sciezka = "zadania.md"
`,
  );
  const env = {
    CZUJKA_JEDNOSTKA: `${root}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${root}/config.ts`,
    CZUJKA_BOTY: `${root}/boty`,
    CZUJKA_DANE: `${root}/dane`,
  };
  const file = `${bot}/czujki.toml`;
  let run = await captured(() =>
    withEnv(env, () => main(["test", file, "--cisza-na", "2026-12-11T19:00"]))
  );
  assertEquals(run.code, 0);
  assertStringIncludes(run.out, "okna ciszy: pt 18:00 → sb 20:00 (UTC)");
  assertStringIncludes(
    run.out,
    "2026-12-11 19:00 (UTC): cisza do 2026-12-12 20:00 (UTC)",
  );
  assertStringIncludes(
    run.out,
    "cisza: 2026-12-18 18:00 (UTC) → 2026-12-19 20:00 (UTC)",
  );
  run = await captured(() =>
    withEnv(env, () => main(["test", file, "--cisza-na", "2026-12-10"]))
  );
  assertStringIncludes(run.out, "2026-12-10 00:00 (UTC): poza ciszą");
  assertStringIncludes(
    run.out,
    "cisza: 2026-12-11 18:00 (UTC) → 2026-12-12 20:00 (UTC)",
  );
  // C1-11: niemożliwa godzina to błąd, nie „poza ciszą” z kodem 0.
  for (
    const bad of [
      "2026-12-11T99:99",
      "2026-12-11T24:00",
      "2026-12-11T18:60",
      // C1-11, runda 2: także z `Z` i przesunięciem strefy.
      "2026-12-11T24:00Z",
      "2026-12-11T23:60Z",
      "2026-12-11T10:00:60Z",
      "2026-12-11T10:00+24:00",
      // C3-2: przesunięcie bez dwukropka – ta sama walidacja.
      "2026-12-11T10:00+2400",
      "2026-12-11T10:00+0160",
    ]
  ) {
    await assertRejects(
      () =>
        captured(() =>
          withEnv(env, () => main(["test", file, "--cisza-na", bad]))
        ),
      Error,
      "nie ma takiej godziny",
    );
  }
  await assertRejects(
    () =>
      captured(() =>
        withEnv(
          env,
          () => main(["test", file, "--cisza-na", "2026-02-30T10:00Z"]),
        )
      ),
    Error,
    "nie ma takiej daty",
  );
  for (const at of ["2026-12-11T20:00+01:00", "2026-12-11T20:00+0100"]) {
    run = await captured(() =>
      withEnv(env, () => main(["test", file, "--cisza-na", at]))
    );
    assertEquals(run.code, 0, at);
    assertStringIncludes(
      run.out,
      "2026-12-11 19:00 (UTC): cisza do 2026-12-12 20:00 (UTC)",
    );
  }
  // C1-11: zwykły test pokazuje stan okien (trwa cisza albo nie, następna).
  run = await captured(() => withEnv(env, () => main(["test", file])));
  assertEquals(run.code, 0, run.out);
  assert(!run.out.includes("okno ciszy pominięte"), run.out);
  assertStringIncludes(run.out, "cisza nie wstrzymuje testu");
  assertStringIncludes(run.out, "okna ciszy: pt 18:00 → sb 20:00 (UTC)");
  assert(
    /TRWA CISZA do |teraz poza ciszą: demon budziłby od razu/.test(run.out),
    run.out,
  );
  assertStringIncludes(run.out, "następna cisza: ");
  run = await captured(() =>
    withEnv(env, () => main(["sprawdz", file, "--bez-t3"]))
  );
  assertStringIncludes(run.out, "okna ciszy: pt 18:00 → sb 20:00 (UTC)");
  assertStringIncludes(run.out, "następna cisza: ");
});

Deno.test("test (C2-3): poza oknem ciszy, ale w ciszy czujki – nie „budziłby od razu”", async () => {
  const root = await Deno.makeTempDir();
  const bot = `${root}/boty/alfa`;
  await Deno.mkdir(bot, { recursive: true });
  await Deno.mkdir(`${root}/dane`);
  await Deno.writeTextFile(`${bot}/zadania.md`, "- [ ] zadanie\n");
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  // Okno ciszy za trzy dni, godziny aktywności za 12 h: teraz poza oknem,
  // ale poza godzinami aktywności.
  const day = ["nd", "pn", "wt", "sr", "cz", "pt", "sb"][
    (now.getUTCDay() + 3) % 7
  ];
  const active = (now.getUTCHours() + 12) % 24;
  const text = (quiet: string) =>
    `[[okno_ciszy]]
strefa = "UTC"
od = { dzien = "${day}", godzina = "10:00" }
do = { dzien = "${day}", godzina = "11:00" }

[[czujka]]
nazwa = "zadania"
watek = "bot-alfa"
co = "5m"
strefa = "UTC"
${quiet}
[czujka.zrodlo]
typ = "plik"
sciezka = "zadania.md"
`;
  const env = {
    CZUJKA_JEDNOSTKA: `${root}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${root}/config.ts`,
    CZUJKA_BOTY: `${root}/boty`,
    CZUJKA_DANE: `${root}/dane`,
  };
  const file = `${bot}/czujki.toml`;
  await Deno.writeTextFile(
    file,
    text(`[czujka.cisza]\ngodziny = "${two(active)}:00-${two(active)}:30"\n`),
  );
  let run = await captured(() => withEnv(env, () => main(["test", file])));
  assertEquals(run.code, 0, run.out);
  assert(!run.out.includes("demon budziłby od razu"), run.out);
  assertStringIncludes(
    run.out,
    "teraz poza oknem ciszy, ale trwa cisza czujki",
  );
  // Bez [czujka.cisza]: poza oknem demon budziłby od razu.
  await Deno.writeTextFile(file, text(""));
  run = await captured(() => withEnv(env, () => main(["test", file])));
  assertEquals(run.code, 0, run.out);
  assertStringIncludes(run.out, "teraz poza ciszą: demon budziłby od razu");
});

Deno.test("test (C2-3, runda 3): w oknie ciszy, w trakcie ciszy czujki – nie „zbiera zdarzenia”, wyjście po obu", async () => {
  const root = await Deno.makeTempDir();
  const bot = `${root}/boty/alfa`;
  await Deno.mkdir(bot, { recursive: true });
  await Deno.mkdir(`${root}/dane`);
  await Deno.writeTextFile(`${bot}/zadania.md`, "- [ ] zadanie\n");
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const days = ["nd", "pn", "wt", "sr", "cz", "pt", "sb"];
  // Okno ciszy: cały dzisiejszy dzień (UTC). Godziny aktywności za ok. 12 h
  // (nigdy o północy): teraz cisza czujki, a po końcu okna jeszcze trwa.
  const active = (now.getUTCHours() + 12) % 24 || 1;
  const tomorrow = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
  const env = {
    CZUJKA_JEDNOSTKA: `${root}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${root}/config.ts`,
    CZUJKA_BOTY: `${root}/boty`,
    CZUJKA_DANE: `${root}/dane`,
  };
  const file = `${bot}/czujki.toml`;
  await Deno.writeTextFile(
    file,
    `[[okno_ciszy]]
strefa = "UTC"
od = { dzien = "${days[now.getUTCDay()]}", godzina = "00:00" }
do = { dzien = "${days[tomorrow.getUTCDay()]}", godzina = "00:00" }

[[czujka]]
nazwa = "zadania"
watek = "bot-alfa"
co = "5m"
strefa = "UTC"
[czujka.cisza]
godziny = "${two(active)}:00-${two(active)}:30"
[czujka.zrodlo]
typ = "plik"
sciezka = "zadania.md"
`,
  );
  const run = await captured(() => withEnv(env, () => main(["test", file])));
  assertEquals(run.code, 0, run.out);
  assertStringIncludes(run.out, "TRWA CISZA do ");
  assert(!run.out.includes("zbiera zdarzenia"), run.out);
  assert(!run.out.includes("wybudzenia wyjdą po oknie;"), run.out);
  assertStringIncludes(run.out, "nie sprawdza źródła (cisza czujki: ");
  assertStringIncludes(
    run.out,
    `wybudzenia wyjdą najwcześniej ${tomorrow.toISOString().slice(0, 10)} ${
      two(active)
    }:00 (UTC) (po oknie i ciszy czujki)`,
  );
});

Deno.test("wakeFrom (C2-3, runda 4): wspólna chwila po oknie i ciszy czujki szukana do roku naprzód", () => {
  const text = (pause: string, hours: string) =>
    `[[okno_ciszy]]
strefa = "Europe/Berlin"
szerokosc = 50.0
dlugosc = 10.0
${pause}

[[czujka]]
nazwa = "zadania"
watek = "bot-alfa"
co = "5m"
strefa = "Europe/Berlin"
[czujka.cisza]
godziny = "${hours}"
dni = "sb"
[czujka.zrodlo]
typ = "plik"
sciezka = "zadania.md"
`;
  const deps = { secret: () => Promise.resolve("x") };
  // Okno od piątkowego do sobotniego zachodu, aktywność tylko w soboty
  // 17:00–17:30: latem sobota 17:00 wypada w oknie, wspólna przerwa dopiero
  // jesienią, po wielu tygodniach.
  const sunset = parseBot(
    "alfa",
    text(
      'od = { dzien = "pt", zachod = 0 }\ndo = { dzien = "sb", zachod = 0 }',
      "17:00-17:30",
    ),
    deps,
    "/nie/ma",
  ).watches[0];
  const from = Date.parse("2027-06-04T12:00:00Z");
  const out = wakeFrom(sunset, from);
  assert(typeof out === "number", String(out));
  assert(out > from + 90 * 86_400_000, new Date(out).toISOString());
  assert(out < from + 366 * 86_400_000, new Date(out).toISOString());
  assertEquals(pausedAt(sunset.pauses, out), null);
  assertEquals(quietState(sunset.quiet!, out), null);
  // Sobota 17:00 czasu lokalnego.
  const local = new Intl.DateTimeFormat("pl-PL", {
    timeZone: "Europe/Berlin",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(out);
  assertStringIncludes(local, "17:00");
  // Aktywność tylko w czasie okna: brak wspólnej chwili w najbliższym roku.
  const never = parseBot(
    "alfa",
    text(
      'od = { dzien = "pt", godzina = "00:00" }\ndo = { dzien = "nd", godzina = "00:00" }',
      "10:00-11:00",
    ),
    deps,
    "/nie/ma",
  ).watches[0];
  assertEquals(wakeFrom(never, from), "none");
});

Deno.test("test (C2-3, runda 4): cisza czujki kończy się w oknie ciszy – wybudzenia dopiero po obu", async () => {
  const root = await Deno.makeTempDir();
  const bot = `${root}/boty/alfa`;
  await Deno.mkdir(bot, { recursive: true });
  await Deno.mkdir(`${root}/dane`);
  await Deno.writeTextFile(`${bot}/zadania.md`, "- [ ] zadanie\n");
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const days = ["nd", "pn", "wt", "sr", "cz", "pt", "sb"];
  // Aktywność HH:00–HH:30 za ok. 12 h; okno ciszy HH:00–HH+1:00 tego dnia:
  // cisza czujki kończy się w oknie, a po oknie znów trwa (do jutra HH:00).
  const active = (now.getUTCHours() + 12) % 24;
  const day = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + (active > now.getUTCHours() ? 0 : 1),
  );
  const start = new Date(day + active * 3_600_000);
  const end = new Date(start.getTime() + 3_600_000);
  const wake = new Date(start.getTime() + 86_400_000);
  const env = {
    CZUJKA_JEDNOSTKA: `${root}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${root}/config.ts`,
    CZUJKA_BOTY: `${root}/boty`,
    CZUJKA_DANE: `${root}/dane`,
  };
  const file = `${bot}/czujki.toml`;
  await Deno.writeTextFile(
    file,
    `[[okno_ciszy]]
strefa = "UTC"
od = { dzien = "${days[start.getUTCDay()]}", godzina = "${two(active)}:00" }
do = { dzien = "${days[end.getUTCDay()]}", godzina = "${
      two(end.getUTCHours())
    }:00" }

[[czujka]]
nazwa = "zadania"
watek = "bot-alfa"
co = "5m"
strefa = "UTC"
[czujka.cisza]
godziny = "${two(active)}:00-${two(active)}:30"
[czujka.zrodlo]
typ = "plik"
sciezka = "zadania.md"
`,
  );
  const run = await captured(() => withEnv(env, () => main(["test", file])));
  assertEquals(run.code, 0, run.out);
  assertStringIncludes(
    run.out,
    "teraz poza oknem ciszy, ale trwa cisza czujki",
  );
  assertStringIncludes(
    run.out,
    `wybudzenia wyjdą najwcześniej ${wake.toISOString().slice(0, 10)} ${
      two(active)
    }:00 (UTC) (po oknie i ciszy czujki)`,
  );
});

Deno.test("szabat: sprawdz, status i podgląd rozpoznają wyciszony termin bez T3, sekretów i zapisów", async () => {
  const root = await Deno.makeTempDir();
  const bot = `${root}/boty/alfa`;
  await Deno.mkdir(bot, { recursive: true });
  const file = `${bot}/czujki.toml`;
  const env = {
    CZUJKA_JEDNOSTKA: `${root}/czujka.service`,
    CZUJKA_FLOTA_CONFIG_TS: `${root}/brak-config.ts`,
    CZUJKA_BOTY: `${root}/boty`,
    CZUJKA_DANE: `${root}/dane`,
    CZUJKA_T3: `${root}/brak-t3`,
  };
  await Deno.mkdir(env.CZUJKA_DANE);
  await Deno.writeTextFile(
    file,
    sabbathWatch("poczatek", -30) + `
[czujka.cisza]
dni = "sb"
` + sabbathWatch("koniec", 30),
  );
  const run = (args: string[]) =>
    captured(() => withEnv(env, () => main(args)));
  for (const args of [["sprawdz", file, "--bez-t3"], ["status"]]) {
    const { code, out } = await run(args);
    assertEquals(code, 0);
    assertStringIncludes(out, "szabat: początek szabatu");
    assertStringIncludes(out, "szabat: koniec szabatu");
    assertStringIncludes(out, "plan: najbliższy termin");
    assertStringIncludes(out, "cisza, brak wybudzenia w terminie ważności");
    assert(!out.includes("co 120s"));
  }
  const { code, out } = await run([
    "test",
    file,
    "--czujka",
    "poczatek",
    "--ostatnie",
    "2",
  ]);
  assertEquals(code, 0);
  assertEquals(out.match(/brak wybudzenia/g)?.length, 2);
  assertEquals(out.match(/Dostawa: test/g)?.length, 1);
  assertStringIncludes(out, "Odnotuj poczatek.");
  assert(!out.includes("koniec szabatu"));
  assertEquals(Array.from(Deno.readDirSync(env.CZUJKA_DANE)), []);
});
