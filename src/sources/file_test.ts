import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { ConfigError } from "../types.ts";
import { FILE_BYTES, FILE_LINES, FileSource, parseFileConfig } from "./file.ts";

async function bot() {
  const root = await Deno.makeTempDir();
  const dir = `${root}/bot`;
  await Deno.mkdir(dir);
  const source = (sciezka = "zadania.md", wzorzec?: string) =>
    new FileSource(
      parseFileConfig({
        typ: "plik",
        sciezka,
        ...(wzorzec ? { wzorzec } : {}),
      }),
      dir,
    );
  return { root, dir, source };
}

Deno.test("plik: ścieżka tylko względna, bez .., wzorzec poprawny", () => {
  for (const sciezka of ["/etc/passwd", "../x.md", "a/../../x.md", "~/x", ""]) {
    assertThrows(
      () => parseFileConfig({ typ: "plik", sciezka }),
      ConfigError,
      "sciezka",
    );
  }
  assertThrows(
    () => parseFileConfig({ typ: "plik", sciezka: "a.md", wzorzec: "(" }),
    ConfigError,
    "wzorzec",
  );
  assertThrows(
    () => parseFileConfig({ typ: "plik", sciezka: "a.md", inne: 1 }),
    ConfigError,
    "nieznane pole",
  );
  assertEquals(
    parseFileConfig({ typ: "plik", sciezka: "./a.md" }).sciezka,
    "a.md",
  );
});

Deno.test("plik: budzi o niepusty zbiór linii, o ten sam zbiór drugi raz nie", async () => {
  const { dir, source } = await bot();
  const s = source();
  // Brak pliku = pusty zbiór, bez błędu.
  let r = await s.poll(null, 50);
  assertEquals(r.items, []);
  await Deno.writeTextFile(
    `${dir}/zadania.md`,
    "# Pytania\n- [ ] pierwsze\n- [x] gotowe\n  * [ ] drugie\nzwykła linia\n",
  );
  r = await s.poll(r.cursor, 50);
  assertEquals(r.items.map((i) => i.ref), ["linia 2 (nowa)", "linia 4 (nowa)"]);
  assertEquals(r.items[0].fields, { tresc: "- [ ] pierwsze" });
  assertEquals(r.heading, "Pasujące linie");
  const first = r.cursor;
  r = await s.poll(first, 50);
  assertEquals(r.items, [], "ten sam zbiór – bez wybudzenia");
  // Kolejność linii bez znaczenia dla odcisku.
  await Deno.writeTextFile(
    `${dir}/zadania.md`,
    "  * [ ] drugie\n- [ ] pierwsze\n",
  );
  assertEquals((await s.poll(first, 50)).items, []);
  await Deno.writeTextFile(
    `${dir}/zadania.md`,
    "- [ ] pierwsze\n  * [ ] drugie\n- [ ] trzecie\n",
  );
  r = await s.poll(first, 50);
  assertEquals(r.items.map((i) => i.ref), [
    "linia 1",
    "linia 2",
    "linia 3 (nowa)",
  ]);
  // Wszystko zrobione: pusty zbiór nie budzi.
  await Deno.writeTextFile(`${dir}/zadania.md`, "- [x] pierwsze\n");
  r = await s.poll(r.cursor, 50);
  assertEquals(r.items, []);
  // Odcisk pochodzenia różni wybudzenia o różne zbiory.
  await Deno.writeTextFile(`${dir}/zadania.md`, "- [ ] nowe\n");
  const again = await s.poll(r.cursor, 50);
  assertEquals(again.items.length, 1);
  assert(again.origin!.parts.some((p) => p.name === "odcisk"));
});

Deno.test("plik: własny wzorzec i podkatalog", async () => {
  const { dir, source } = await bot();
  await Deno.mkdir(`${dir}/notatki`);
  await Deno.writeTextFile(`${dir}/notatki/p.md`, "PYTANIE: a\nb\nPYTANIE: c");
  const r = await source("notatki/p.md", "^PYTANIE:").poll(null, 50);
  assertEquals(r.items.length, 2);
});

Deno.test("plik: nie wychodzi poza katalog bota przez dowiązania", async () => {
  const { root, dir, source } = await bot();
  await Deno.writeTextFile(`${root}/obcy.md`, "- [ ] tajne\n");
  await Deno.symlink(`${root}/obcy.md`, `${dir}/zadania.md`);
  await assertRejects(() => source().poll(null, 50), Error, "poza katalog");
  await assertRejects(() => source().recent(5), Error, "poza katalog");
  // Dowiązany katalog pośredni.
  await Deno.mkdir(`${root}/zewn`);
  await Deno.writeTextFile(`${root}/zewn/z.md`, "- [ ] tajne\n");
  await Deno.symlink(`${root}/zewn`, `${dir}/sub`);
  await assertRejects(
    () => source("sub/z.md").poll(null, 50),
    Error,
    "poza katalog",
  );
  // Dowiązanie wewnątrz katalogu bota jest w porządku.
  await Deno.writeTextFile(`${dir}/prawdziwy.md`, "- [ ] moje\n");
  await Deno.symlink(`${dir}/prawdziwy.md`, `${dir}/skrot.md`);
  assertEquals((await source("skrot.md").poll(null, 50)).items.length, 1);
  // Katalog zamiast pliku.
  await Deno.mkdir(`${dir}/katalog`);
  await assertRejects(
    () => source("katalog").poll(null, 50),
    Error,
    "zwykłym plikiem",
  );
});

Deno.test("plik: lawina linii i duży plik – uwagi, nic nie przepada bez śladu", async () => {
  const { dir, source } = await bot();
  const many = Array.from({ length: FILE_LINES + 20 }, (_, i) => `- [ ] z${i}`);
  await Deno.writeTextFile(`${dir}/zadania.md`, many.join("\n"));
  const r = await source().poll(null, 50);
  assertEquals(r.items.length, FILE_LINES);
  assertStringIncludes(r.notes.join("\n"), `jest ${FILE_LINES + 20}`);
  const big = "- [ ] duże\n" + "x".repeat(FILE_BYTES) + "\n- [ ] za granicą\n";
  await Deno.writeTextFile(`${dir}/zadania.md`, big);
  const r2 = await source().poll(null, 50);
  assertEquals(r2.items.length, 1);
  assertStringIncludes(r2.notes.join("\n"), "tylko początek");
});
