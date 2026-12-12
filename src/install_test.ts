import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { assertRejects } from "@std/assert";
import {
  install,
  installedEnvironmentsCommand,
  systemdQuote,
  systemdUnquote,
  UNIT_MARKER,
} from "./install.ts";
import { dataDir, unitPath } from "./paths.ts";
import { script, t3Cli, t3Wrapped } from "./testing/fakes.ts";

Deno.test("instaluj: jednostka z wąskimi uprawnieniami, dowiązanie, bez systemctl przy --bez-uruchamiania", async () => {
  const dir = await Deno.makeTempDir();
  const calls: string[][] = [];
  const options = {
    repo: "/opt/czujka",
    unitDir: `${dir}/systemd`,
    binDir: `${dir}/bin`,
    deno: "/opt/deno/bin/deno",
    botsDir: "/home/u/.t3/boty",
    dataDir: "/home/u/.local/share/czujka-botow",
    t3: "/home/u/.local/bin/t3",
    configScript: "/home/u/.agents/skills/config/config.ts",
    endpoints: ["imap.gmail.com:993", "imap.example.com:143"],
    start: false,
    exec: (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return Promise.resolve();
    },
  };
  const unit = await install(options);
  const text = await Deno.readTextFile(unit);
  assertStringIncludes(
    text,
    "--allow-net=api.typesafe.ai:443,imap.gmail.com:993,imap.example.com:143",
  );
  assertStringIncludes(
    text,
    "--allow-read=/home/u/.t3/boty,/home/u/.local/share/czujka-botow",
  );
  assertStringIncludes(
    text,
    "--allow-write=/home/u/.local/share/czujka-botow ",
  );
  assert(text.startsWith(`${UNIT_MARKER}\n`));
  assertStringIncludes(
    text,
    "--allow-run=/home/u/.local/bin/t3,/home/u/.agents/skills/config/config.ts",
  );
  assertStringIncludes(text, "--cached-only");
  assertStringIncludes(text, "RestartPreventExitStatus=2");
  assertStringIncludes(text, "Environment=PATH=/opt/deno/bin:");
  assert(!/--allow-(all|ffi|sys)|-A /.test(text));
  assertEquals(
    await Deno.readLink(`${dir}/bin/czujka-botow`),
    "/opt/czujka/bin/czujka-botow",
  );
  assertEquals(calls.map((c) => c[1]), ["cache"]);

  // Ta sama jednostka zapisana już przez --bez-uruchamiania: działający demon
  // i tak musi wstać od nowa.
  await install({ ...options, start: true });
  assertEquals(calls.slice(2).map((c) => c.join(" ")), [
    "systemctl --user daemon-reload",
    "systemctl --user enable czujka-botow.service",
    "systemctl --user restart czujka-botow.service",
  ]);
  // Zmieniona jednostka (nowy serwer): działający demon musi wstać od nowa.
  calls.length = 0;
  await install({
    ...options,
    start: true,
    endpoints: [...options.endpoints, "imap.nowy.example:993"],
  });
  assertEquals(calls.slice(1).map((c) => c.join(" ")), [
    "systemctl --user daemon-reload",
    "systemctl --user enable czujka-botow.service",
    "systemctl --user restart czujka-botow.service",
  ]);
});

Deno.test("instaluj: katalogi cache źródła limitów tylko do odczytu", async () => {
  const dir = await Deno.makeTempDir();
  const options = {
    repo: "/opt/czujka",
    unitDir: `${dir}/systemd`,
    binDir: `${dir}/bin`,
    deno: "/opt/deno/bin/deno",
    botsDir: "/home/u/.t3/boty",
    dataDir: "/home/u/.local/share/czujka-botow",
    t3: "/home/u/.local/bin/t3",
    configScript: "/home/u/.agents/skills/config/config.ts",
    endpoints: ["usage.example.test:443"],
    readPaths: ["/home/u/.t3/caches", "/home/u/.t3/caches"],
    start: false,
    exec: () => Promise.resolve(),
  };
  const text = await Deno.readTextFile(await install(options));
  assertStringIncludes(
    text,
    "--allow-read=/home/u/.t3/boty,/home/u/.local/share/czujka-botow,/home/u/.t3/caches ",
  );
  assertStringIncludes(
    text,
    "--allow-write=/home/u/.local/share/czujka-botow ",
  );
  await assertRejects(
    () => install({ ...options, readPaths: ["wzgledna/sciezka"] }),
    Error,
    "ścieżka do odczytu",
  );
  await assertRejects(
    () => install({ ...options, readPaths: ["/a,/b"] }),
    Error,
    "ścieżka do odczytu",
  );
});

Deno.test("instaluj (U-2): osobne polecenie T3 dla połączonych środowisk", async () => {
  const dir = await Deno.makeTempDir();
  const options = {
    repo: "/opt/czujka",
    unitDir: `${dir}/systemd`,
    binDir: `${dir}/bin`,
    deno: "/opt/deno/bin/deno",
    botsDir: "/home/u/.t3/boty",
    dataDir: "/home/u/.local/share/czujka-botow",
    t3: "/home/u/.local/bin/t3",
    configScript: "/home/u/.agents/skills/config/config.ts",
    endpoints: [],
    start: false,
    exec: () => Promise.resolve(),
  };
  // Bez zmiennej: jednostka jak dotąd, bez drugiego polecenia.
  const plain = await install(options);
  let text = await Deno.readTextFile(plain);
  assert(!text.includes("Environment=CZUJKA_T3_SRODOWISKA"));
  assertStringIncludes(
    text,
    "--allow-run=/home/u/.local/bin/t3,/home/u/.agents/skills/config/config.ts ",
  );
  assertEquals(await installedEnvironmentsCommand(plain), undefined);
  // Ze zmienną: w środowisku usługi i w --allow-run.
  const unit = await install({
    ...options,
    t3Environments: "/opt/t3-srodowiska/bin/t3",
  });
  text = await Deno.readTextFile(unit);
  assertStringIncludes(
    text,
    "Environment=CZUJKA_T3_SRODOWISKA=/opt/t3-srodowiska/bin/t3\n",
  );
  assertStringIncludes(
    text,
    "--allow-run=/home/u/.local/bin/t3,/opt/t3-srodowiska/bin/t3,/home/u/.agents/skills/config/config.ts ",
  );
  assertStringIncludes(text, "CZUJKA_T3,CZUJKA_T3_SRODOWISKA,");
  assertEquals(
    await installedEnvironmentsCommand(unit),
    "/opt/t3-srodowiska/bin/t3",
  );
  await assertRejects(
    () => install({ ...options, t3Environments: "t3-wzgledne" }),
    Error,
    "CZUJKA_T3_SRODOWISKA",
  );
  assertEquals(
    await installedEnvironmentsCommand(`${dir}/brak.service`),
    undefined,
  );
});

Deno.test("instaluj (L2-2): ścieżka z cudzysłowem, ukośnikiem i % czytana z jednostki tak, jak ją zapisano", async () => {
  const dir = await Deno.makeTempDir();
  const odd = '/opt/dziwne "nazwy"\\a 50%/t3';
  const unit = await install({
    repo: "/opt/czujka",
    unitDir: `${dir}/systemd`,
    binDir: `${dir}/bin`,
    deno: "/opt/deno/bin/deno",
    botsDir: "/home/u/.t3/boty",
    dataDir: "/home/u/.local/share/czujka-botow",
    t3: "/home/u/.local/bin/t3",
    configScript: "/home/u/.agents/skills/config/config.ts",
    endpoints: [],
    start: false,
    exec: () => Promise.resolve(),
    t3Environments: odd,
  });
  const text = await Deno.readTextFile(unit);
  assertStringIncludes(
    text,
    'Environment="CZUJKA_T3_SRODOWISKA=/opt/dziwne \\"nazwy\\"\\\\a 50%%/t3"\n',
  );
  // Wcześniej: fałszywe „brak”/„różnica” przy takiej ścieżce.
  assertEquals(await installedEnvironmentsCommand(unit), odd);
  // W obie strony, także dla wartości bez cudzysłowu.
  for (
    const value of [
      "/a/b",
      "/a b/50%",
      'A="x"',
      "C:\\d\\e",
      '"',
      "\\",
      "%%",
    ]
  ) {
    assertEquals(systemdUnquote(systemdQuote(value)), value);
  }
  assertEquals(systemdUnquote('"bez końca'), undefined);
  assertEquals(systemdUnquote('"zły \\x"'), undefined);
});

Deno.test("instaluj (C1-1): przypięte kopie starych T3 – tylko do uruchamiania, poza zapisem demona", async () => {
  const dir = await Deno.makeTempDir();
  const options = {
    repo: "/opt/czujka",
    unitDir: `${dir}/systemd`,
    binDir: `${dir}/bin`,
    deno: "/opt/deno/bin/deno",
    botsDir: "/home/u/.t3/boty",
    dataDir: `${dir}/dane`,
    t3: await t3Wrapped(dir, "t3", { version: "0.1.13", flag: false }),
    t3Environments: await t3Wrapped(dir, "t3-fork", {
      version: "0.1.13",
      flag: false,
    }),
    configScript: "/opt/config.ts",
    endpoints: [],
    start: false,
    exec: () => Promise.resolve(),
  };
  const unit = async () => await Deno.readTextFile(await install(options));
  const allowed = (text: string, flag: string) =>
    new RegExp(`--allow-${flag}=(\\S+)`).exec(text)![1].split(",");
  const copies = [`${dir}/dane-cli/t3`, `${dir}/dane-cli/t3-srodowiska`];
  let text = await unit();
  assertEquals(allowed(text, "run"), [
    options.t3,
    options.t3Environments,
    ...copies,
    options.configScript,
  ]);
  assertEquals(allowed(text, "write"), [`${dir}/dane`]);
  for (const copy of copies) {
    assertEquals((await Deno.stat(copy)).mode! & 0o777, 0o500);
  }
  const copied = (await Deno.readTextFile(copies[0])).trimEnd().split("\n");
  assertEquals(
    copied.at(-1),
    `exec '${await Deno.realPath("/bin/sh")}' '${await Deno.realPath(
      `${dir}/wersje/t3-0.1.13/cli`,
    )}' "$@"`,
  );
  // Ponowna instalacja po aktualizacji: nowe T3 nie dostaje kopii. Kopii nie ma
  // też program pod zmienną ścieżką ani nakładka, której nie da się ustalić.
  await t3Wrapped(dir, "t3", { version: "0.1.16", flag: false });
  text = await unit();
  assertEquals(allowed(text, "run").includes(copies[0]), false);
  await assertRejects(() => Deno.stat(copies[0]), Deno.errors.NotFound);
  const loose = [
    () => t3Cli(dir, "t3", { version: "0.1.13", flag: false }),
    () => script(dir, "t3", `exec "${dir}/wersje/t3-0.1.13/cli" "$@"`),
    () => script(dir, "t3", `exec ${dir}/nie-ma "$@"`),
  ];
  for (const make of loose) {
    await make();
    text = await unit();
    assertEquals(allowed(text, "run").includes(copies[0]), false);
  }
});

Deno.test("instaluj: cytowanie ścieżek dla systemd", () => {
  assertEquals(systemdQuote("/a/b"), "/a/b");
  assertEquals(systemdQuote("/a b/50%"), '"/a b/50%%"');
});

Deno.test("instaluj: nie nadpisuje cudzej jednostki ani cudzego dowiązania", async () => {
  const dir = await Deno.makeTempDir();
  const calls: string[][] = [];
  const options = {
    repo: "/opt/czujka",
    unitDir: `${dir}/systemd`,
    binDir: `${dir}/bin`,
    deno: "/opt/deno/bin/deno",
    botsDir: "/home/u/.t3/boty",
    dataDir: "/home/u/.local/share/czujka-botow",
    t3: "/home/u/.local/bin/t3",
    configScript: "/home/u/.agents/skills/config/config.ts",
    endpoints: [],
    start: true,
    exec: (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return Promise.resolve();
    },
  };
  const unit = `${dir}/systemd/czujka-botow.service`;
  const link = `${dir}/bin/czujka-botow`;
  await Deno.mkdir(`${dir}/systemd`);
  await Deno.mkdir(`${dir}/bin`);

  // Cudza jednostka pod tą samą nazwą.
  const foreign = "[Unit]\nDescription=inny program\n";
  await Deno.writeTextFile(unit, foreign);
  await assertRejects(() => install(options), Error, "nie pochodzi od");
  assertEquals(await Deno.readTextFile(unit), foreign);
  await Deno.remove(unit);

  // Cudze dowiązanie.
  await Deno.symlink("/opt/inna-czujka/bin/czujka", link);
  await assertRejects(() => install(options), Error, "nie nadpisuję");
  assertEquals(await Deno.readLink(link), "/opt/inna-czujka/bin/czujka");
  await Deno.remove(link);

  // Zwykły plik zamiast dowiązania.
  await Deno.writeTextFile(link, "#!/bin/sh\n");
  await assertRejects(() => install(options), Error, "nie jest dowiązaniem");
  assertEquals(await Deno.readTextFile(link), "#!/bin/sh\n");
  await Deno.remove(link);

  // Odmowa przed czymkolwiek: ani deno cache, ani systemctl, ani pliku jednostki.
  assertEquals(calls, []);
  await assertRejects(() => Deno.stat(unit), Deno.errors.NotFound);

  // Własna jednostka i dowiązanie: ponowna instalacja przechodzi.
  await install(options);
  await install(options);
  assertEquals(await Deno.readLink(link), "/opt/czujka/bin/czujka-botow");
  assertEquals(
    calls.filter((c) => c[0] === "systemctl").map((c) => c.join(" ")).slice(-2),
    [
      "systemctl --user enable czujka-botow.service",
      "systemctl --user restart czujka-botow.service",
    ],
  );
});

Deno.test("ścieżki: własny katalog danych i jednostka, nie wspólne ze starą czujką", () => {
  const saved = ["HOME", "XDG_DATA_HOME", "CZUJKA_DANE", "CZUJKA_JEDNOSTKA"]
    .map(
      (k) => [k, Deno.env.get(k)] as const,
    );
  try {
    Deno.env.set("HOME", "/home/u");
    for (const k of ["XDG_DATA_HOME", "CZUJKA_DANE", "CZUJKA_JEDNOSTKA"]) {
      Deno.env.delete(k);
    }
    assertEquals(dataDir(), "/home/u/.local/share/czujka-botow");
    assertEquals(
      unitPath(),
      "/home/u/.config/systemd/user/czujka-botow.service",
    );
  } finally {
    for (const [k, v] of saved) {
      v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    }
  }
});
