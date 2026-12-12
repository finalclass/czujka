/**
 * Przypięte kopie poleceń T3. Pod `~/.local/bin/t3` leży nakładka, którą
 * aktualizacja podmienia w dowolnej chwili, więc odczyt wersji i wysyłka przez
 * nią mogą trafić do dwóch różnych wydań. Kopia (robi ją `instaluj`) uruchamia
 * wprost pliki, na które nakładka wskazywała przy instalacji, i odmawia (kod
 * 126), gdy któryś z nich się zmienił. Tylko przez nią wolno budzić bez
 * `--no-answer`. Katalog kopii leży poza katalogiem danych: demon nie ma do
 * niego prawa zapisu.
 */
import { sendsWithoutAnswering } from "./wake.ts";

/** Ścieżki kopii dla `CZUJKA_T3` i `CZUJKA_T3_SRODOWISKA`. */
export function pinnedPaths(
  dataDir: string,
): { t3: string; environments: string } {
  return {
    t3: `${dataDir}-cli/t3`,
    environments: `${dataDir}-cli/t3-srodowiska`,
  };
}

/** Największa nakładka, jaką czytamy. */
const WRAPPER_BYTES = 16_384;

/** Nakładka: samo `exec` bezwzględnych ścieżek i argumentów wywołania. */
const EXEC = /^exec((?:\s+(?:'\/[^']+'|\/[A-Za-z0-9_@+=:,./-]+))+)\s+"\$@"$/;

async function head(path: string): Promise<string> {
  using file = await Deno.open(path);
  const buffer = new Uint8Array(128);
  const read = await file.read(buffer) ?? 0;
  return new TextDecoder().decode(buffer.subarray(0, read)).split("\n", 1)[0];
}

/**
 * Pliki, które polecenie naprawdę uruchamia (program i jego argumenty), albo
 * `undefined`, gdy nie da się tego ustalić na pewno. Nakładki w powłoce innej
 * niż samo `exec` nie zgadujemy.
 */
async function targets(
  command: string,
  depth = 0,
): Promise<string[] | undefined> {
  const path = await Deno.realPath(command);
  const info = await Deno.stat(path);
  if (!info.isFile || path.includes("'") || depth > 5) return undefined;
  if (!/^#!.*sh\b/.test(await head(path))) {
    // Program pod samą ścieżką polecenia: podmieni go aktualizacja.
    return path === command && depth === 0 ? undefined : [path];
  }
  if (info.size > WRAPPER_BYTES) return undefined;
  const lines = (await Deno.readTextFile(path)).replace(/\\\n/g, " ")
    .split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const match = lines.length === 1 ? EXEC.exec(lines[0]) : null;
  if (!match) return undefined;
  const words = [...match[1].matchAll(/'([^']+)'|(\S+)/g)]
    .map((m) => m[1] ?? m[2]);
  const program = await targets(words[0], depth + 1);
  if (!program) return undefined;
  const rest: string[] = [];
  for (const word of words.slice(1)) {
    const file = await Deno.realPath(word);
    if (!(await Deno.stat(file)).isFile || file.includes("'")) return undefined;
    rest.push(file);
  }
  return [...program, ...rest];
}

/** Bez numeru urządzenia: na btrfs zmienia się po restarcie maszyny. */
const IDENTITY = ["-Lc", "%i:%s:%.9Y", "--"];

/** Plik, a dla skryptu także jego katalog (program dzielony na wiele plików). */
async function guarded(files: string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const file of files) {
    out.add(file);
    if (!(await head(file)).startsWith("\x7fELF")) {
      out.add(file.slice(0, file.lastIndexOf("/")) || "/");
    }
  }
  return [...out];
}

async function pinnedText(command: string): Promise<string | undefined> {
  const files = await targets(command);
  if (!files) return undefined;
  const paths = await guarded(files);
  const stat = await new Deno.Command("stat", { args: [...IDENTITY, ...paths] })
    .output();
  if (!stat.success) return undefined;
  const words = (list: string[]) => list.map((w) => `'${w}'`).join(" ");
  return `#!/bin/sh
# Przypięta kopia polecenia T3; tworzy ją \`czujka-botow instaluj\`.
[ "$(stat ${IDENTITY[0]} '${IDENTITY[1]}' -- ${words(paths)})" = '${
    new TextDecoder().decode(stat.stdout).trimEnd()
  }' ] || {
  echo "pliki polecenia T3 zmieniły się od instalacji czujki" >&2
  exit 126
}
exec ${words(files)} "$@"
`;
}

/**
 * Robi (albo odświeża) kopię `command` pod `target`, o ile uruchomiona przez nią
 * wersja nigdy nie odpowiada na pytania; inaczej kopii nie ma. Pod `target`
 * nigdy nie leży kopia niesprawdzona. Zwraca, czy kopia jest.
 */
export async function pin(command: string, target: string): Promise<boolean> {
  const fresh = `${target}.nowa`;
  try {
    const text = await pinnedText(command);
    if (text !== undefined) {
      const dir = target.slice(0, target.lastIndexOf("/"));
      await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
      await Deno.remove(fresh).catch(() => {});
      await Deno.writeTextFile(fresh, text, { mode: 0o500 });
      if (await sendsWithoutAnswering(fresh)) {
        await Deno.rename(fresh, target);
        return true;
      }
    }
  } catch {
    // Polecenia nie ma albo nie da się go ustalić: bez kopii.
  }
  for (const path of [fresh, target]) {
    await Deno.remove(path).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
  return false;
}
