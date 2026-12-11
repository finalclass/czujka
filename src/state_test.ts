import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { emptyState, StateStore, validateState } from "./state.ts";

Deno.test("stan: brak pliku, zapis 0600, kolejne zapisy po kolei", async () => {
  const dir = await Deno.makeTempDir();
  const store = new StateStore(`${dir}/dane`);
  assertEquals(await store.load(), emptyState());
  const states = [1, 2, 3].map((n) => ({
    ...emptyState(),
    heartbeat: String(n),
  }));
  await Promise.all(states.map((s) => store.save(s)));
  assertEquals((await store.load()).heartbeat, "3");
  assertEquals((await Deno.stat(store.path)).mode! & 0o777, 0o600);
});

Deno.test("stan: zły bieżący plik – start z poprzedniego; oba złe – odłożone na bok i `lost`", async () => {
  const dir = await Deno.makeTempDir();
  const logs: string[] = [];
  const store = new StateStore(dir, (l) => logs.push(l));
  await store.save({ ...emptyState(), heartbeat: "1" });
  await store.save({ ...emptyState(), heartbeat: "2" });
  await Deno.writeTextFile(store.path, '{"version":1,"watches":[]}');
  assertEquals((await store.load()).heartbeat, "1", "z stan.prev.json");
  assertStringIncludes(logs.join("\n"), "zły plik stanu");
  await Deno.writeTextFile(store.previous, "{ucięty");
  await assertRejects(() => store.load(false)); // status niczego nie rusza
  assertEquals(await Deno.readTextFile(store.previous), "{ucięty");
  const fresh = await store.load();
  assert(fresh.lost, "uwaga o przerwanej ciągłości, nie cichy reset");
  assertEquals(fresh.watches, {});
  const names = [];
  for await (const e of Deno.readDir(dir)) names.push(e.name);
  assertEquals(names.filter((n) => n.includes(".zepsuty-")).length, 2);
});

Deno.test("stan: walidacja odrzuca zły kształt pól", () => {
  const ok = emptyState();
  validateState(ok);
  for (
    const bad of [
      { ...ok, version: 2 },
      { ...ok, deliveries: [{ id: "x" }] },
      { ...ok, watches: { a: { cursor: 1, next: "jutro", failures: 0 } } },
      { ...ok, files: { a: 1 } },
      { ...ok, heartbeat: 5 },
    ]
  ) {
    assertThrows(() => validateState(bad));
  }
});
