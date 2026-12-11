import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  emptyState,
  LOST_DAYS,
  type State,
  StateStore,
  validateState,
} from "./state.ts";

const marked = (mark: string): State => ({ ...emptyState(), dirError: mark });

Deno.test("stan: brak pliku, zapis 0600, kolejne zapisy po kolei", async () => {
  const dir = await Deno.makeTempDir();
  const store = new StateStore(`${dir}/dane`);
  assertEquals(await store.load(), emptyState());
  await Promise.all(["1", "2", "3"].map((n) => store.save(marked(n))));
  assertEquals((await store.load()).dirError, "3");
  assertEquals((await Deno.stat(store.path)).mode! & 0o777, 0o600);
});

Deno.test("stan: zły bieżący plik – start z poprzedniego; oba złe – odłożone na bok i nadrabianie 7 dni", async () => {
  const dir = await Deno.makeTempDir();
  const logs: string[] = [];
  const store = new StateStore(dir, (l) => logs.push(l));
  await store.save(marked("1"));
  await store.save(marked("2"));
  await Deno.writeTextFile(store.path, '{"version":1,"watches":[]}');
  assertEquals((await store.load()).dirError, "1", "z stan.prev.json");
  assertStringIncludes(logs.join("\n"), "zły plik stanu");
  await Deno.writeTextFile(store.previous, "{ucięty");
  await assertRejects(() => store.load(false)); // status niczego nie rusza
  assertEquals(await Deno.readTextFile(store.previous), "{ucięty");
  assertEquals(await store.recovery(), undefined);
  const before = Date.now();
  const fresh = await store.load();
  const since = await store.recovery();
  assert(since, "znacznik odzyskiwania, nie cichy reset");
  const back = before - Date.parse(since);
  assert(
    Math.abs(back - LOST_DAYS * 86_400_000) < 60_000,
    `stałe ${LOST_DAYS} dni wstecz, nie mtime`,
  );
  assertEquals(fresh.watches, {});
  const names = [];
  for await (const e of Deno.readDir(dir)) names.push(e.name);
  assertEquals(names.filter((n) => n.includes(".zepsuty-")).length, 2);
});

Deno.test("stan: po wstaniu z kopii zapis nie nadpisuje dobrej kopii zepsutym plikiem", async () => {
  const dir = await Deno.makeTempDir();
  const store = new StateStore(dir, () => {});
  await store.save(marked("1"));
  await store.save(marked("2"));
  await Deno.writeTextFile(store.path, "{zepsuty");
  const state = await store.load();
  assertEquals(state.dirError, "1");
  await store.save(marked("3"));
  assertEquals(
    validateState(JSON.parse(await Deno.readTextFile(store.previous)))
      .dirError,
    "1",
  );
  await Deno.writeTextFile(store.path, "{znowu");
  assertEquals((await store.load()).dirError, "1", "kopia wciąż dobra");
});

Deno.test("stan: zapis przechodzi przez walidator; brak punktu startowego to jawne null", async () => {
  const dir = await Deno.makeTempDir();
  const store = new StateStore(dir, () => {});
  const bad = emptyState();
  bad.watches["a/b"] = { cursor: undefined, next: 0, failures: 1 };
  await assertRejects(() => store.save(bad), Error, "walidacji");
  await assertRejects(() => Deno.stat(store.path), Deno.errors.NotFound);
  const good = emptyState();
  good.watches["a/b"] = { cursor: null, next: 0, failures: 1 };
  await store.save(good);
  assertEquals((await store.load(false)).watches["a/b"].cursor, null);
});

Deno.test("stan: fsync pliku przed rename i katalogu po nim", async () => {
  const dir = await Deno.makeTempDir();
  const calls: string[] = [];
  class Spy extends StateStore {
    protected override async fsync(path: string): Promise<void> {
      const exists = async (p: string) =>
        await Deno.stat(p).then(() => true, () => false);
      calls.push(
        `${
          path === dir ? "katalog" : path.endsWith(".tmp") ? "tmp" : path
        }:${await exists(`${this.path}.tmp`)}`,
      );
      await super.fsync(path);
    }
  }
  await new Spy(dir).save(emptyState());
  assertEquals(calls, ["tmp:true", "katalog:false"]);
});

Deno.test("stan: puls w osobnym pliku", async () => {
  const dir = await Deno.makeTempDir();
  const store = new StateStore(dir);
  assertEquals(await store.lastBeat(), undefined);
  await store.beat("2026-12-10T12:00:00.000Z");
  assertEquals(await store.lastBeat(), "2026-12-10T12:00:00.000Z");
  await assertRejects(() => Deno.stat(store.path), Deno.errors.NotFound);
});

Deno.test("stan: walidacja odrzuca zły kształt pól", () => {
  const ok = emptyState();
  validateState(ok);
  for (
    const bad of [
      { ...ok, version: 2 },
      { ...ok, deliveries: [{ id: "x" }] },
      { ...ok, watches: { a: { cursor: 1, next: "jutro", failures: 0 } } },
      { ...ok, watches: { a: { next: 0, failures: 0 } } },
      { ...ok, files: { a: 1 } },
      { ...ok, dirError: 5 },
    ]
  ) {
    assertThrows(() => validateState(bad));
  }
});

Deno.test("stan: znacznik odzyskiwania zapisany trwale przed odłożeniem złych plików i przeżywa przerwę", async () => {
  const dir = await Deno.makeTempDir();
  const calls: string[] = [];
  class Spy extends StateStore {
    protected override async fsync(path: string): Promise<void> {
      const exists = (p: string) => Deno.stat(p).then(() => true, () => false);
      if (path.endsWith("odzyskiwanie.json.tmp")) {
        calls.push(
          `znacznik, stan.json na miejscu: ${await exists(this.path)}`,
        );
      }
      await super.fsync(path);
    }
  }
  const store = new Spy(dir);
  await Deno.writeTextFile(store.path, "{zły");
  await Deno.writeTextFile(store.previous, "{też zły");
  await store.load();
  assertEquals(calls, ["znacznik, stan.json na miejscu: true"]);
  const since = await store.recovery();
  assert(since);
  // Przerwa przed zapisem nowego stanu: oba pliki zniknęły, znacznik został.
  const again = new StateStore(dir);
  assertEquals(await again.load(), emptyState());
  assertEquals(await again.recovery(), since, "data nadrabiania bez zmian");
  // Ponowne odzyskiwanie nie przesuwa daty na później.
  await Deno.writeTextFile(again.path, "{zły");
  await again.load();
  assertEquals(await again.recovery(), since);
  await again.finishRecovery();
  assertEquals(await again.recovery(), undefined);
  // Nieczytelny znacznik = w razie wątpliwości nadrabiamy.
  await Deno.writeTextFile(again.recoveryPath, "{");
  assert(await again.recovery());
});

Deno.test("stan: nieczytelne pliki stanu i znacznika nie przerywają startu", async () => {
  const dir = await Deno.makeTempDir();
  const logs: string[] = [];
  const store = new StateStore(dir, (l) => logs.push(l));
  // Nieczytelny znacznik = nadrabianie 7 dni.
  await Deno.writeTextFile(store.recoveryPath, "{}");
  await Deno.chmod(store.recoveryPath, 0o000);
  const since = await store.recovery();
  assert(
    since && Date.now() - Date.parse(since) >= LOST_DAYS * 86_400_000 - 5_000,
  );
  await store.finishRecovery();
  assertEquals(await store.recovery(), undefined);
  // Nieczytelny bieżący plik: start z poprzedniego.
  await store.save(marked("stary"));
  await store.save(marked("nowy"));
  await Deno.chmod(store.path, 0o000);
  assertEquals((await store.load()).dirError, "stary");
  // Oba nieczytelne: odłożone, znacznik, pusty stan.
  await Deno.chmod(store.previous, 0o000);
  assertEquals(await store.load(), emptyState());
  assert(await store.recovery());
  await assertRejects(() => Deno.stat(store.path), Deno.errors.NotFound);
  assert(
    logs.some((l) => l.includes("nieczytelny plik stanu")),
    logs.join("\n"),
  );
});

Deno.test("stan: znacznika nie da się zapisać – nadrabianie w pamięci, złe pliki zostają, stan nie trafia na dysk bez znacznika", async () => {
  const dir = await Deno.makeTempDir();
  const broken = { value: true };
  class Full extends StateStore {
    protected override async fsync(path: string): Promise<void> {
      if (broken.value && path.endsWith("odzyskiwanie.json.tmp")) {
        throw new Error("błąd we/wy");
      }
      await super.fsync(path);
    }
  }
  const store = new Full(dir, () => {});
  await Deno.writeTextFile(store.path, "{zły");
  assertEquals(await store.load(), emptyState());
  const since = await store.recovery();
  assert(since, "nadrabianie w pamięci");
  assertEquals(
    await Deno.readTextFile(store.path),
    "{zły",
    "zły plik na miejscu",
  );
  await assertRejects(() => store.save(marked("x")));
  assertEquals(
    await Deno.readTextFile(store.path),
    "{zły",
    "bez znacznika nie zapisano",
  );
  broken.value = false;
  await store.save(marked("x"));
  assertEquals(
    await new StateStore(dir).recovery(),
    since,
    "znacznik trwały przed stanem",
  );
  assertEquals((await store.load()).dirError, "x");
});

Deno.test("stan: data nadrabiania po błędzie odczytu znacznika nie jest trwała – znacznik zapisany przed stanem", async () => {
  const dir = await Deno.makeTempDir();
  const locked = `${dir}/zamkniety`;
  await Deno.mkdir(locked);
  class Locked extends StateStore {
    override get recoveryPath(): string {
      return `${locked}/odzyskiwanie.json`;
    }
  }
  // Odczyt nieistniejącego znacznika kończy się PermissionDenied.
  await Deno.chmod(locked, 0o600);
  try {
    const store = new Locked(dir, () => {});
    const since = await store.recovery();
    assert(since);
    await Deno.chmod(locked, 0o700); // dostęp wraca
    await store.save(marked("po"));
    assertEquals(
      await new Locked(dir, () => {}).recovery(),
      since,
      "znacznik trwały przed zapisem stanu",
    );
    // Oba pliki złe, znacznika nie da się ani odczytać, ani zapisać: pliki zostają.
    await Deno.writeTextFile(store.path, "{zły");
    await Deno.writeTextFile(store.previous, "{zły");
    await Deno.remove(`${locked}/odzyskiwanie.json`);
    await Deno.chmod(locked, 0o600);
    const again = new Locked(dir, () => {});
    assertEquals(await again.load(), emptyState());
    assertEquals(
      await Deno.readTextFile(again.path),
      "{zły",
      "plik na miejscu",
    );
  } finally {
    await Deno.chmod(locked, 0o700);
  }
});
