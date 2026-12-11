import { assertEquals } from "@std/assert";
import { emptyState, StateStore } from "./state.ts";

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
