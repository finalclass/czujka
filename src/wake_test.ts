import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  answerGuard,
  AwaitsAnswerError,
  neverAnswers,
  NO_ANSWER_UNSUPPORTED,
  NO_ENVIRONMENTS_COMMAND,
  t3Waker,
  validThread,
} from "./wake.ts";
import { pin, pinnedPaths } from "./pinned.ts";
import { script, t3Cli, t3Wrapped } from "./testing/fakes.ts";

Deno.test("wake: t3 thread send z treścią przez stdin", async () => {
  const dir = await Deno.makeTempDir();
  const t3 = await script(
    dir,
    "t3",
    `printf '%s\\n' "$@" > "${dir}/args"; cat > "${dir}/stdin"; echo '{"runId":"r1"}'`,
  );
  await t3Waker(t3)("bot-123", "treść «x»\n");
  assertEquals(
    await Deno.readTextFile(`${dir}/args`),
    "thread\nsend\n--no-answer\nbot-123\n-\n--json\n",
  );
  assertEquals(await Deno.readTextFile(`${dir}/stdin`), "treść «x»\n");
  await assertRejects(
    () => t3Waker(t3)("bot-123", "x", "--all"),
    Error,
    "środowisk",
  );
});

Deno.test("wake (U-2): wątek w połączonym środowisku tylko osobnym poleceniem", async () => {
  const dir = await Deno.makeTempDir();
  const local = await script(
    dir,
    "t3",
    `echo lokalne >> "${dir}/lokalne"; cat >/dev/null; echo '{}'`,
  );
  const remote = await script(
    dir,
    "t3-srodowiska",
    `printf '%s\\n' "$@" > "${dir}/args"; cat > "${dir}/stdin"; echo '{"runId":"r1"}'`,
  );
  // Bez osobnego polecenia: błąd, zwykłe polecenie nie jest wołane.
  await assertRejects(
    () => t3Waker(local)("bot-123", "x", "env-1234"),
    Error,
    NO_ENVIRONMENTS_COMMAND,
  );
  await assertRejects(() => Deno.readTextFile(`${dir}/lokalne`));
  // Z osobnym poleceniem: --environment idzie tylko do niego.
  await t3Waker(local, remote)("bot-123", "treść", "env-1234");
  assertEquals(
    await Deno.readTextFile(`${dir}/args`),
    "thread\nsend\n--environment\nenv-1234\n--no-answer\nbot-123\n-\n--json\n",
  );
  assertEquals(await Deno.readTextFile(`${dir}/stdin`), "treść");
  await assertRejects(() => Deno.readTextFile(`${dir}/lokalne`));
  // Lokalny wątek nadal zwykłym poleceniem, bez --environment.
  await t3Waker(local, remote)("bot-123", "x");
  assertEquals(await Deno.readTextFile(`${dir}/lokalne`), "lokalne\n");
  // Odmowa połączonego środowiska: zwykły błąd (do ponowienia).
  const refused = await script(
    dir,
    "odmowa",
    `cat >/dev/null; echo 'Linked environment env-1234: thread not found' >&2; exit 1`,
  );
  await assertRejects(
    () => t3Waker(local, refused)("bot-123", "x", "env-1234"),
    Error,
    "kodem 1: Linked environment env-1234: thread not found",
  );
});

Deno.test("wake: błąd t3 i zły identyfikator", async () => {
  const dir = await Deno.makeTempDir();
  const fail = await script(
    dir,
    "fail",
    `cat >/dev/null; echo 'server not running' >&2; exit 3`,
  );
  await assertRejects(
    () => t3Waker(fail)("bot-1", "x"),
    Error,
    "kodem 3: server not running",
  );
  await assertRejects(
    () => t3Waker(fail)("-x", "x"),
    Error,
    "identyfikator",
  );
  assertEquals(validThread("thread:delegated-task:a%3Ab"), true);
  assertEquals(validThread("bot 1"), false);
  assertEquals(validThread("bot-36aaf9de"), true);
});

const read = (path: string) => Deno.readTextFile(path).catch(() => "");

/** Oba tory dostawy: lokalny i do połączonego środowiska. */
const PATHS = [
  { track: "lokalny", environment: undefined, args: "" },
  {
    track: "środowisko",
    environment: "env-1234",
    args: "--environment env-1234 ",
  },
];

for (const { track, environment, args } of PATHS) {
  const waker = (cli: string, copy?: string) =>
    environment
      ? t3Waker("/nie-ma-t3", cli, { copies: { environments: copy } })
      : t3Waker(cli, undefined, { copies: { t3: copy } });

  Deno.test(`wake (--no-answer, ${track}): pytanie w wątku to kod 4, nic nie wysłano`, async () => {
    const dir = await Deno.makeTempDir();
    const cli = await t3Cli(dir, "cli", {
      version: "0.1.16",
      flag: true,
      answers: true,
    });
    await Deno.writeTextFile(`${dir}/pytanie`, "");
    await assertRejects(
      () => waker(cli)("bot-1", "x", environment),
      AwaitsAnswerError,
    );
    assertEquals(await read(`${dir}/wyslane`), "");
    await Deno.remove(`${dir}/pytanie`);
    await waker(cli)("bot-1", "x", environment);
    assertEquals(await read(`${dir}/wyslane`), "cli: x\n");
    const call = `cli thread send ${args}--no-answer bot-1 - --json\n`;
    assertEquals(await read(`${dir}/wywolania`), call + call);
  });

  Deno.test(`wake (--no-answer, ${track}): stare CLI bez flagi, po podmianie od razu z flagą`, async () => {
    const dir = await Deno.makeTempDir();
    const cli = await t3Wrapped(dir, "cli", { version: "0.1.13", flag: false });
    const copy = pinnedPaths(`${dir}/dane`).t3;
    assertEquals(await pin(cli, copy), true);
    await Deno.remove(`${dir}/wywolania`);
    const wake = waker(cli, copy);
    const old = "wersje/cli-0.1.13/cli";
    // Duża treść: stare CLI odrzuca flagę bez czytania stdin (zerwany potok).
    const big = "x".repeat(300_000);
    await wake("bot-1", big, environment);
    assertEquals(await read(`${dir}/wyslane`), `${old}: ${big}\n`);
    assertEquals(
      await read(`${dir}/wywolania`),
      `${old} thread send ${args}--no-answer bot-1 - --json\n` +
        `${old} --version\n` +
        `${old} thread send ${args}bot-1 - --json\n`,
    );
    // Podmiana pod tą samą ścieżką, ten sam waker: już pierwsza próba z flagą.
    await Deno.remove(`${dir}/wywolania`);
    await t3Cli(dir, "cli", { version: "0.1.16", flag: true, answers: true });
    await Deno.writeTextFile(`${dir}/pytanie`, "");
    await assertRejects(
      () => wake("bot-1", "y", environment),
      AwaitsAnswerError,
    );
    assertEquals(
      await read(`${dir}/wywolania`),
      `cli thread send ${args}--no-answer bot-1 - --json\n`,
    );
  });

  Deno.test(`wake (C1-1, ${track}): podmiana CLI między odczytem wersji a wysyłką nie odpowiada na pytanie`, async () => {
    const dir = await Deno.makeTempDir();
    const cli = await t3Wrapped(dir, "cli", {
      version: "0.1.13",
      flag: false,
      onVersion:
        `if [ -e "${dir}/nowe" ]; then mv "${dir}/nowe" "${dir}/cli"; fi`,
    });
    const copy = pinnedPaths(`${dir}/dane`).t3;
    assertEquals(await pin(cli, copy), true);
    // Aktualizacja: odczyt wersji 0.1.13 i zaraz potem podmiana nakładki.
    await t3Wrapped(dir, "nowe", {
      version: "0.1.16",
      flag: false,
      answers: true,
    });
    await Deno.writeTextFile(`${dir}/pytanie`, "");
    await waker(cli, copy)("bot-1", "x", environment);
    assertEquals(await read(`${dir}/wyslane`), "wersje/cli-0.1.13/cli: x\n");
    await assertRejects(() => Deno.stat(`${dir}/nowe`), Deno.errors.NotFound);
    // Pliki przypiętej wersji nadpisane w miejscu: kopia odmawia.
    await Deno.remove(`${dir}/wyslane`);
    await t3Cli(dir, "wersje/cli-0.1.13/cli", {
      version: "0.1.13",
      flag: false,
      answers: true,
    });
    await assertRejects(
      () => waker(cli, copy)("bot-1", "x", environment),
      Error,
      NO_ANSWER_UNSUPPORTED,
    );
    assertEquals(await read(`${dir}/wyslane`), "");
  });

  Deno.test(`wake (C1-1, ${track}): bez przypiętej kopii stare CLI nie wysyła bez flagi`, async () => {
    const dir = await Deno.makeTempDir();
    const cli = await t3Cli(dir, "cli", { version: "0.1.13", flag: false });
    for (const copy of [undefined, `${dir}/nie-ma`]) {
      await assertRejects(
        () => waker(cli, copy)("bot-1", "x", environment),
        Error,
        NO_ANSWER_UNSUPPORTED,
      );
    }
    assertEquals(await read(`${dir}/wyslane`), "");
  });

  Deno.test(`wake (C1-3, ${track}): kod 0 z nieczytelnym wynikiem to wysłana wiadomość`, async () => {
    const dir = await Deno.makeTempDir();
    const cli = await script(dir, "cli", `cat >/dev/null; echo nie-json`);
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    await (environment
      ? t3Waker("/nie-ma-t3", cli, { log })
      : t3Waker(cli, undefined, { log }))("bot-1", "x", environment);
    assertEquals(logs.length, 1);
    assertStringIncludes(logs[0], "nieczytelny wynik");
  });

  Deno.test(`wake (--no-answer, ${track}): nowe CLI bez flagi nie wysyła`, async () => {
    const dir = await Deno.makeTempDir();
    await Deno.writeTextFile(`${dir}/pytanie`, "");
    for (const version of ["0.1.16", "0.2.0", "0.1.15-nightly.1", "dziwna"]) {
      const cli = await t3Cli(dir, "cli", {
        version,
        flag: false,
        answers: true,
      });
      await assertRejects(
        () => waker(cli)("bot-1", "x", environment),
        Error,
        NO_ANSWER_UNSUPPORTED,
      );
    }
    assertEquals(await read(`${dir}/wyslane`), "");
  });
}

Deno.test("wake (--no-answer): lokalny wątek przez CLI forka, gdy zwykłe t3 nie zna flagi", async () => {
  const dir = await Deno.makeTempDir();
  const stock = await t3Cli(dir, "t3", {
    version: "0.1.16",
    flag: false,
    answers: true,
  });
  const fork = await t3Cli(dir, "fork", {
    version: "0.1.16",
    flag: true,
    answers: true,
  });
  const wake = t3Waker(stock, fork);
  await Deno.writeTextFile(`${dir}/pytanie`, "");
  await assertRejects(() => wake("bot-1", "x"), AwaitsAnswerError);
  assertEquals(await read(`${dir}/wyslane`), "");
  await Deno.remove(`${dir}/pytanie`);
  await wake("bot-1", "x");
  assertEquals(await read(`${dir}/wyslane`), "fork: x\n");
  assertEquals(
    (await read(`${dir}/wywolania`)).trim().split("\n").at(-1),
    "fork thread send --no-answer bot-1 - --json",
  );
  assertEquals(await answerGuard(stock), "brak");
  assertEquals(await answerGuard(fork), "flaga");
  assertEquals(await answerGuard(`${dir}/nie-ma`), "brak");
  // Między podmianą T3 a przebudową forka: budzi kopia forka sprzed 0.1.16.
  await t3Wrapped(dir, "fork", { version: "0.1.13", flag: false });
  assertEquals(await answerGuard(fork), "stare");
  const copies = pinnedPaths(`${dir}/dane`);
  assertEquals(await pin(stock, copies.t3), false);
  assertEquals(await pin(fork, copies.environments), true);
  await t3Waker(stock, fork, { copies })("bot-1", "y");
  assertEquals(
    await read(`${dir}/wyslane`),
    "fork: x\nwersje/fork-0.1.13/cli: y\n",
  );
});

Deno.test("wake (--no-answer): bez flagi tylko dokładnie znane stare wersje", () => {
  for (const v of ["t3 v0.1.13\n", "0.1.15", "v0.1.0"]) {
    assertEquals(neverAnswers(v), true, v);
  }
  for (
    const v of ["", "t3 v0.1.16", "t3 v0.2.1", "t3 v0.1.13-x", "t3 v0.0.0", "1"]
  ) assertEquals(neverAnswers(v), false, v);
});
