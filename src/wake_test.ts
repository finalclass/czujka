import { assertEquals, assertRejects } from "@std/assert";
import { NO_ENVIRONMENTS_COMMAND, t3Waker, validThread } from "./wake.ts";
import { script } from "./testing/fakes.ts";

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
    "thread\nsend\nbot-123\n-\n--json\n",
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
    "thread\nsend\n--environment\nenv-1234\nbot-123\n-\n--json\n",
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

Deno.test("wake: błąd t3, zły JSON i zły identyfikator", async () => {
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
  const garbage = await script(dir, "garbage", `cat >/dev/null; echo nie-json`);
  await assertRejects(
    () => t3Waker(garbage)("bot-1", "x"),
    Error,
    "nieczytelny",
  );
  await assertRejects(
    () => t3Waker(garbage)("-x", "x"),
    Error,
    "identyfikator",
  );
  assertEquals(validThread("thread:delegated-task:a%3Ab"), true);
  assertEquals(validThread("bot 1"), false);
  assertEquals(validThread("bot-36aaf9de"), true);
});
