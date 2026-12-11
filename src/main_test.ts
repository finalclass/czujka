import { assertEquals, assertRejects } from "@std/assert";
import { installedEndpoints } from "./install.ts";
import { main } from "./main.ts";
import { StateStore } from "./state.ts";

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
