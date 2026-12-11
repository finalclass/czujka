import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { ConfigError } from "../types.ts";
import {
  FILE_BYTES,
  FILE_LINES,
  FILE_MATCHES,
  type FileLimits,
  FileSource,
  parseFileConfig,
} from "./file.ts";

async function bot() {
  const root = await Deno.makeTempDir();
  const dir = `${root}/bot`;
  await Deno.mkdir(dir);
  const source = (
    sciezka = "zadania.md",
    wzorzec?: string,
    limits?: FileLimits,
  ) =>
    new FileSource(
      parseFileConfig({
        typ: "plik",
        sciezka,
        ...(wzorzec ? { wzorzec } : {}),
      }),
      dir,
      limits,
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

/** Czas modyfikacji w przeszłości (ctime ustawia się wtedy na „teraz”). */
async function settle(path: string) {
  const past = new Date(Date.now() - 60_000);
  await Deno.utime(path, past, past);
}

/**
 * Odstęp dłuższy niż takt zegara plików: zmiana w tym samym takcie co
 * odczyt jest celowo traktowana jak zmiana tuż po nim (następny przebieg).
 */
const pause = () => new Promise((done) => setTimeout(done, 30));

const tasks = (n: number) =>
  Array.from({ length: n }, (_, i) => `- [ ] p${i + 1}`);

type Change = [string, (l: string[]) => string[], boolean];

// `restart`: zmienia kolejność pasujących linii (ocena od nowa); inaczej
// seria trwa dalej. Pierwsze cztery nie zmieniają zbioru pasujących linii,
// więc sam odcisk zbioru ich nie odróżni.
const CHANGES: Change[] = [
  [
    "501 na początek",
    (l) => [l[500], ...l.slice(0, 500), ...l.slice(501)],
    true,
  ],
  [
    "zamiana 1 i 600",
    (l) => [l[599], ...l.slice(1, 599), l[0], ...l.slice(600)],
    true,
  ],
  ["odwrócenie", (l) => [...l].reverse(), true],
  [
    "przesunięcie 500 na koniec",
    (l) => [...l.slice(0, 499), ...l.slice(500), l[499]],
    true,
  ],
  ["usunięcie pierwszej", (l) => l.slice(1), true],
  ["nowa na początku", (l) => ["- [ ] nowa", ...l], true],
  ["niepasująca na początku", (l) => ["tekst", ...l], false],
];

Deno.test("plik: zmiana pliku między porcjami – ocena od nowa na nowej migawce, każda linia oceniona przed zatwierdzeniem (R1-2)", async () => {
  for (const [name, change, restart] of CHANGES) {
    for (const old of [false, true]) {
      const label = `${name}${old ? " (stary czas modyfikacji)" : ""}`;
      const { dir, source } = await bot();
      const path = `${dir}/zadania.md`;
      const before = tasks(1000);
      await Deno.writeTextFile(path, before.join("\n"));
      if (old) await settle(path);
      const s = source();
      let r = await s.poll(null, 500);
      assertEquals(r.items.length, 500);
      assert(r.more);
      const after = change(before);
      await pause();
      await Deno.writeTextFile(path, after.join("\n"));
      if (old) await settle(path);
      // Od zmiany: wszystkie porcje aż do zatwierdzenia.
      const evaluated: string[] = [];
      let cursor = r.cursor;
      let pages = 0;
      do {
        r = await s.poll(cursor, 500);
        evaluated.push(...r.items.map((i) => i.text));
        cursor = r.cursor;
      } while (r.more && ++pages < 10);
      assertEquals(r.more, false, label);
      const matching = after.filter((l) => l.startsWith("- [ ]"));
      assertEquals(evaluated, restart ? matching : matching.slice(500), label);
      assertEquals(
        (await s.poll(cursor, 500)).items,
        [],
        `${label}: zatwierdzony`,
      );
    }
  }
});

Deno.test("plik: jedna migawka na serię porcji – plik czytany raz, nie przy każdej porcji, także świeżo zapisany (R2-4)", async () => {
  const { dir, source } = await bot();
  const path = `${dir}/zadania.md`;
  const many = tasks(1000);
  await Deno.writeTextFile(path, many.join("\n"));
  const s = source();
  let cursor: unknown = null;
  let r;
  const seen: string[] = [];
  do {
    r = await s.poll(cursor, 50);
    seen.push(...r.items.map((i) => i.text));
    cursor = r.cursor;
  } while (r.more);
  assertEquals(seen, many);
  assertEquals(s.reads, 1, "20 porcji z jednego odczytu");
  // Sam znacznik zmieniony (ta sama treść): ponowny odczyt, seria trwa dalej.
  r = await s.poll(null, 50);
  const reads = s.reads;
  await pause();
  await Deno.writeTextFile(path, many.join("\n"));
  r = await s.poll(r.cursor, 50);
  assertEquals(r.items[0].text, "- [ ] p51", "kontynuacja od pozycji");
  assertEquals(s.reads, reads + 1);
  // Nowa instancja (restart demona): odczyt i kontynuacja tej samej migawki.
  const fresh = source();
  r = await fresh.poll(r.cursor, 50);
  assertEquals(r.items[0].text, "- [ ] p101");
  assertEquals(fresh.reads, 1);
  // Rozsądne twarde limity dla pliku z listą zadań.
  assertEquals(FILE_BYTES, 8 * 1024 * 1024);
  assertEquals(FILE_MATCHES, 5_000);
});

Deno.test("plik: zmiana bez zmiany rozmiaru, z przywróconym czasem modyfikacji – ocena od nowa albo w następnym przebiegu, nic nie ginie", async () => {
  const { dir, source } = await bot();
  const path = `${dir}/zadania.md`;
  const many = tasks(200);
  const rewrite = async (lines: string[]) => {
    const info = await Deno.stat(path);
    await Deno.writeTextFile(path, lines.join("\n"));
    await Deno.utime(path, info.atime!, info.mtime!);
  };
  // Zmiana w tym samym takcie co odczyt (Deno podaje ctime z dokładnością do
  // sekundy, czas modyfikacji przywrócony): znacznik może jej nie widzieć.
  // Wtedy seria kończy się na ocenionej migawce, a następny przebieg czyta
  // plik od nowa i zgłasza zmianę.
  await Deno.writeTextFile(path, many.join("\n"));
  let s = source();
  let r = await s.poll(null, 50);
  await rewrite(["- [ ] q1", ...many.slice(1)]);
  const seen: string[] = [];
  let cursor = r.cursor;
  for (let i = 0; i < 20; i++) {
    r = await s.poll(cursor, 50);
    seen.push(...r.items.map((x) => x.text));
    cursor = r.cursor;
    if (!r.more && !r.items.length) break;
  }
  assert(seen.includes("- [ ] q1"), "zmiana zgłoszona");
  assertEquals(r.items, [], "zatwierdzony bieżący stan");
  // Zmiana po upływie sekundy: widoczna w znaczniku, ocena od nowa.
  await Deno.writeTextFile(path, many.join("\n"));
  s = source();
  r = await s.poll(null, 50);
  r = await s.poll(r.cursor, 50);
  assertEquals(s.reads, 1);
  await new Promise((done) => setTimeout(done, 1_100));
  await rewrite([
    many[150],
    ...many.slice(1, 150),
    many[0],
    ...many.slice(151),
  ]);
  r = await s.poll(r.cursor, 50);
  assertEquals(r.items[0].text, "- [ ] p151", "ocena od nowa");
  assertEquals(s.reads, 2);
});
