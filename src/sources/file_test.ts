import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { ConfigError } from "../types.ts";
import { FILE_LINES, FileSource, parseFileConfig } from "./file.ts";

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

Deno.test("plik: lawina linii – wszystkie w porcjach, odcisk dopiero po ostatniej (R1-2)", async () => {
  const { dir, source } = await bot();
  const total = FILE_LINES + 100;
  const many = Array.from({ length: total }, (_, i) => `- [ ] z${i + 1}`);
  await Deno.writeTextFile(`${dir}/zadania.md`, many.join("\n"));
  const s = source();
  const seen: string[] = [];
  let cursor: unknown = null;
  let r;
  let pages = 0;
  do {
    r = await s.poll(cursor, 50);
    seen.push(...r.items.map((i) => i.text));
    cursor = r.cursor;
    pages++;
    if (r.more) {
      // Odcisk jeszcze niezatwierdzony: przerwanie zaczęłoby od nowa, nic nie ginie.
      assertEquals((await s.poll(null, 50)).items.length, 50);
    }
  } while (r.more && pages < 100);
  assertEquals(pages, Math.ceil(total / 50));
  assertEquals(seen, many);
  assertEquals((await s.poll(cursor, 50)).items, [], "zbiór zatwierdzony");
  // Zmiana pliku w trakcie porcji: nowy zbiór od początku.
  r = await s.poll(null, 50);
  await Deno.writeTextFile(`${dir}/zadania.md`, "- [ ] jedno\n");
  const after = await s.poll(r.cursor, 50);
  assertEquals(after.items.map((i) => i.text), ["- [ ] jedno"]);
  assertEquals(after.more, false);
});

Deno.test("plik: pozycja za pierwszym megabajtem jest widoczna (R1-2)", async () => {
  const { dir, source } = await bot();
  const filler = ("x".repeat(99) + "\n").repeat(15_000); // 1,5 MB
  await Deno.writeTextFile(
    `${dir}/zadania.md`,
    "- [ ] na początku\n" + filler + "- [ ] za megabajtem",
  );
  const r = await source().poll(null, 50);
  assertEquals(r.items.map((i) => i.text), [
    "- [ ] na początku",
    "- [ ] za megabajtem",
  ]);
  assertEquals(r.items[1].ref, "linia 15002 (nowa)");
  assertEquals(r.notes, []);
});

Deno.test("plik: przekroczenie twardych limitów budzi uwagą raz na stan (R1-2)", async () => {
  const { dir } = await bot();
  const s = new FileSource(
    parseFileConfig({ typ: "plik", sciezka: "zadania.md" }),
    dir,
    { bytes: 200, matches: 3 },
  );
  await Deno.writeTextFile(`${dir}/zadania.md`, "x".repeat(300) + "\n");
  let r = await s.poll(null, 50);
  assertEquals(r.items, []);
  assertStringIncludes(r.notes.join("\n"), "ponad 200 bajtów");
  r = await s.poll(r.cursor, 50);
  assertEquals(r.notes, [], "ten sam stan – bez ponownej uwagi");
  const lines = Array.from({ length: 5 }, (_, i) => `- [ ] p${i}`).join("\n");
  await Deno.writeTextFile(`${dir}/zadania.md`, lines);
  r = await s.poll(r.cursor, 50);
  assertEquals(r.items.length, 3);
  assertStringIncludes(r.notes.join("\n"), "Pasujących linii jest 5");
  // Mieści się w limitach: uwaga znika, kolejne przekroczenie znowu budzi.
  await Deno.writeTextFile(`${dir}/zadania.md`, "- [ ] p0\n");
  r = await s.poll(r.cursor, 50);
  assertEquals(r.notes, []);
  await Deno.writeTextFile(`${dir}/zadania.md`, "- [ ] p0\n" + "y".repeat(300));
  r = await s.poll(r.cursor, 50);
  assertStringIncludes(r.notes.join("\n"), "ponad 200 bajtów");
});
