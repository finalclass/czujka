import { assertEquals, assertRejects } from "@std/assert";
import { flotaSecrets, redact } from "./secrets.ts";
import { fakeConfigScript } from "./testing/fakes.ts";

Deno.test("secrets: czyta przez skrypt config.ts, błąd nie zawiera wartości, cache z TTL", async () => {
  const dir = await Deno.makeTempDir();
  const path = await fakeConfigScript(dir, {
    "przyklad.mail.user": "wartosc-tajna-1",
  });
  let now = 0;
  const secret = flotaSecrets(path, 1_000, () => now);
  assertEquals(await secret("przyklad.mail.user"), "wartosc-tajna-1");
  const error = await assertRejects(() => secret("przyklad.mail.brak"));
  assertEquals(
    (error as Error).message,
    "Brak klucza przyklad.mail.brak w config.toml Floty.",
  );
  await assertRejects(
    () => secret("zly klucz; rm"),
    Error,
    "Nieprawidłowy klucz",
  );
  assertEquals(redact("x wartosc-tajna-1 y"), "x *** y");
  await Deno.remove(path);
  assertEquals(
    await secret("przyklad.mail.user"),
    "wartosc-tajna-1",
    "z pamięci podręcznej",
  );
  now = 2_000;
  await assertRejects(
    () => secret("przyklad.mail.user"),
    Error,
    "Nie można uruchomić",
  );
});
