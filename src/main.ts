/** CLI: czujka-botow demon | sprawdz | test | status | instaluj */
import { type BotConfig, parseBot, scanBots, type Watch } from "./config.ts";
import {
  describeQuiet,
  describeSchedule,
  formatLocal,
  localParts,
  quietState,
  zonedTime,
} from "./czas.ts";
import { Daemon } from "./daemon.ts";
import { runChain } from "./filters/filter.ts";
import {
  install,
  installedEndpoints,
  installedEnvironmentsCommand,
} from "./install.ts";
import { clean, formatMessage } from "./message.ts";
import {
  describePauses,
  formatInterval,
  nextPause,
  pausedAt,
  pauseIntervals,
} from "./okna_ciszy.ts";
import {
  botsDir,
  configScript,
  dataDir,
  home,
  t3EnvironmentsPath,
  t3Path,
  unitPath,
} from "./paths.ts";
import { flotaSecrets, redact } from "./secrets.ts";
import { FileSource } from "./sources/file.ts";
import { StateStore } from "./state.ts";
import {
  answerGuard,
  NO_ANSWER_UNSUPPORTED,
  sendsWithoutAnswering,
  t3Waker,
} from "./wake.ts";
import { pinnedPaths } from "./pinned.ts";

const USAGE =
  `czujka-botow – demon, który budzi boty T3, gdy w źródle pojawi się coś nowego.

Polecenia:
  czujka-botow sprawdz <czujki.toml> [--bez-t3]   sprawdza plik, klucze Floty i wątek
  czujka-botow test <czujki.toml> [--ostatnie N] [--czujka NAZWA]
                                                  ocenia ostatnie elementy lub pokazuje terminy szabatu, nikogo nie budzi
  czujka-botow test <czujki.toml> --cisza-na RRRR-MM-DD[THH:MM] [--czujka NAZWA]
                                                  granice okien ciszy od tej chwili przez 8 dni
  czujka-botow status                             stan demona, czujek i kolejki wybudzeń
  czujka-botow porzuc <id>                        usuwa niedoręczone wybudzenie (przy zatrzymanym demonie)
  czujka-botow demon                              uruchamia demona (zwykle przez systemd)
  czujka-botow instaluj [--katalog DIR] [--bin DIR] [--imap HOST:PORT,...] [--bez-uruchamiania]
                                                  zapisuje usługę systemd użytkownika; dostęp
                                                  sieciowy wylicza z kont w plikach czujki.toml
`;

function flags(
  args: string[],
): { positional: string[]; opts: Map<string, string | true> } {
  const positional: string[] = [];
  const opts = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const takesValue = [
      "--ostatnie",
      "--czujka",
      "--cisza-na",
      "--katalog",
      "--bin",
      "--imap",
    ].includes(arg);
    if (takesValue) {
      if (i + 1 >= args.length) throw new Error(`${arg}: brak wartości`);
      opts.set(arg, args[++i]);
    } else opts.set(arg, true);
  }
  return { positional, opts };
}

function absolute(path: string): string {
  return path.startsWith("/") ? path : `${Deno.cwd()}/${path}`;
}

/** Zdarzenie o określonym terminie może stracić ważność w ciszy. */
function eventLine(watch: Watch, at: number, expires: number): string {
  const zone = watch.source.calendar!.zone;
  const out = wakeFrom(watch, at);
  const note = out === at
    ? ""
    : typeof out === "number" && out < expires
    ? ` (po ciszy od ${formatLocal(out, zone)})`
    : " (cisza, brak wybudzenia w terminie ważności)";
  return `${formatLocal(at, zone)}${note}`;
}

/** Plan przebiegów i okno ciszy czujki, z informacją, czy trwa cisza. */
function planLines(watch: Watch, now = Date.now()): string[] {
  const event = watch.source.calendar?.next(now);
  const lines = [
    `  plan: ${
      event
        ? `najbliższy termin ${eventLine(watch, event.at, event.expires)}`
        : watch.schedule
        ? describeSchedule(watch.schedule)
        : `co ${watch.intervalMs / 1000}s`
    }`,
  ];
  if (watch.quiet) {
    const later = event
      ? "potem sprawdzi ważność terminu"
      : "potem nadrobi jednym wybudzeniem";
    lines.push(`  okno: ${describeQuiet(watch.quiet)}`);
    const quiet = quietState(watch.quiet, now);
    if (quiet?.unknown) {
      lines.push(
        `  W CISZY (${quiet.reason}) do nieznanej chwili (sprawdzi ponownie ${
          formatLocal(quiet.until, watch.quiet.zone)
        }): nie sprawdza i nie budzi; ${later}`,
      );
    } else if (quiet) {
      lines.push(
        `  W CISZY (${quiet.reason}) do ${
          formatLocal(quiet.until, watch.quiet.zone)
        }: nie sprawdza i nie budzi; ${later}`,
      );
    }
  }
  lines.push(...pauseLines(watch, now));
  return lines;
}

/**
 * Stan teraz, poza oknem ciszy: demon budziłby od razu, chyba że trwa cisza
 * czujki (`[czujka.cisza]`, godziny aktywności albo szabat).
 */
function nowLine(watch: Watch, now: number): string {
  const quiet = watch.quiet ? quietState(watch.quiet, now) : null;
  if (!quiet) return "  teraz poza ciszą: demon budziłby od razu";
  const until = quiet.unknown
    ? "nieznanej chwili"
    : formatLocal(quiet.until, watch.quiet!.zone);
  // Cisza czujki może skończyć się w oknie ciszy: wtedy wybudzenia czekają
  // dłużej.
  const out = quiet.unknown ? quiet.until : wakeFrom(watch, now);
  const tail = out === quiet.until
    ? ""
    : `; ${wakeText(watch, now, watch.pauses?.[0]?.zone ?? watch.quiet!.zone)}`;
  return `  teraz poza oknem ciszy, ale trwa cisza czujki (${quiet.reason}) do ${until}: demon nie budziłby do jej końca${tail}`;
}

/** Okna ciszy czujki: czy cisza trwa, do kiedy i kiedy zaczyna się następna. */
function pauseLines(watch: Watch, now: number): string[] {
  if (!watch.pauses?.length) return [];
  const zone = watch.pauses[0].zone;
  const lines = [`  okna ciszy: ${describePauses(watch.pauses)}`];
  const current = pausedAt(watch.pauses, now);
  if (current) {
    // Cisza czujki (`[czujka.cisza]`) obowiązuje także w oknie: gdy trwa,
    // czujka nie sprawdza źródła; wybudzenia wychodzą dopiero, gdy minie i
    // okno, i cisza czujki.
    const quiet = watch.quiet ? quietState(watch.quiet, now) : null;
    const doing = quiet
      ? `nie sprawdza źródła (cisza czujki: ${quiet.reason}, do ${
        quiet.unknown
          ? "nieznanej chwili"
          : formatLocal(quiet.until, watch.quiet!.zone)
      }) i nie budzi`
      : "zbiera zdarzenia, nie budzi";
    lines.push(
      `  TRWA CISZA do ${formatLocal(current.end, zone)}: ${doing}; ${
        wakeText(watch, current.end, zone)
      }`,
    );
  }
  const next = nextPause(watch.pauses, current ? current.end : now);
  lines.push(
    next
      ? `  następna cisza: ${formatInterval(next, zone)}`
      : "  następna cisza: brak w ciągu 15 dni",
  );
  return lines;
}

/** Horyzont szukania chwili wyjścia wybudzeń ({@link wakeFrom}). */
const WAKE_HORIZON_MS = 366 * 86_400_000;

/**
 * Pierwsza chwila od `from` (w ciągu {@link WAKE_HORIZON_MS}), w której nie
 * trwa ani okno ciszy, ani cisza czujki: `"unknown"`, gdy końca ciszy czujki
 * nie da się przewidzieć, `"none"`, gdy takiej chwili nie ma w horyzoncie.
 */
export function wakeFrom(
  watch: Watch,
  from: number,
): number | "unknown" | "none" {
  let t = from;
  while (t < from + WAKE_HORIZON_MS) {
    const pause = pausedAt(watch.pauses, t);
    const quiet = pause || !watch.quiet ? null : quietState(watch.quiet, t);
    if (!pause && !quiet) return t;
    if (quiet?.unknown) return "unknown";
    const next = pause ? pause.end : quiet!.until;
    // Granica, która nie posuwa czasu naprzód (nie powinna się zdarzyć).
    if (next <= t) return "unknown";
    t = next;
  }
  return "none";
}

/** Opis chwili wyjścia wybudzeń po oknie ciszy i ciszy czujki. */
function wakeText(watch: Watch, from: number, zone: string): string {
  const out = wakeFrom(watch, from);
  return out === from
    ? "wybudzenia wyjdą po oknie"
    : out === "unknown"
    ? "wybudzenia wyjdą po oknie i ciszy czujki (chwila nieznana)"
    : out === "none"
    ? "brak wspólnej chwili poza oknami ciszy i ciszą czujki w najbliższym roku: wybudzenia nie wyjdą"
    : `wybudzenia wyjdą najwcześniej ${
      formatLocal(out, zone)
    } (po oknie i ciszy czujki)`;
}

/**
 * `--cisza-na`: data (`RRRR-MM-DD`, północ w strefie pierwszego okna) albo
 * chwila (`RRRR-MM-DDTHH:MM`, też w tej strefie, chyba że ma strefę lub `Z`).
 */
function pauseDate(text: string, zone: string): number {
  // Godzina (i strefa) sprawdzana także z `Z` albo przesunięciem: `Date.parse`
  // przyjmuje np. 24:00 jako północ następnego dnia.
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):?(\d{2}))?)?$/
      .exec(text);
  if (!m || (m[6] !== undefined && m[7] === undefined)) {
    throw new Error("--cisza-na: data RRRR-MM-DD albo RRRR-MM-DDTHH:MM");
  }
  if (
    m[4] !== undefined &&
    (+m[4] > 23 || +m[5] > 59 || +(m[6] ?? 0) > 59 ||
      +(m[8] ?? 0) > 23 || +(m[9] ?? 0) > 59)
  ) {
    throw new Error(`--cisza-na: nie ma takiej godziny: ${text}`);
  }
  const date = localParts(Date.UTC(+m[1], +m[2] - 1, +m[3], 12), "UTC");
  if (date.month !== +m[2] || date.day !== +m[3]) {
    throw new Error(`--cisza-na: nie ma takiej daty: ${text}`);
  }
  if (m[7] === undefined) {
    return zonedTime(date, m[4] ? +m[4] * 60 + +m[5] : 0, zone);
  }
  // Przesunięcie z dwukropkiem albo bez (`+0100`): do odczytu jednolicie.
  return Date.parse(text.replace(/([+-]\d{2}):?(\d{2})$/, "$1:$2"));
}

/** Granice okien ciszy od podanej chwili przez 8 dni; bez wysyłki. */
function showPauses(watches: Watch[], text: string): number {
  for (const watch of watches) {
    console.log(`== ${watch.id}`);
    if (!watch.pauses?.length) {
      console.log("  bez okien ciszy");
      continue;
    }
    const zone = watch.pauses[0].zone;
    const from = pauseDate(text, zone);
    console.log(`  okna ciszy: ${describePauses(watch.pauses)}`);
    const current = pausedAt(watch.pauses, from);
    console.log(
      `  ${formatLocal(from, zone)}: ${
        current ? `cisza do ${formatLocal(current.end, zone)}` : "poza ciszą"
      }`,
    );
    const list = pauseIntervals(watch.pauses, from, from + 8 * 86_400_000);
    for (const x of list) console.log(`  cisza: ${formatInterval(x, zone)}`);
    if (!list.length) console.log("  brak okien w ciągu 8 dni");
  }
  return 0;
}

/** Czujki z pliku; czujki z błędem w `broken` (pozostałe działają). */
function loadFile(path: string): BotConfig {
  const abs = absolute(path);
  const parts = abs.split("/");
  const bot = parts[parts.length - 2] || "bot";
  const secret = flotaSecrets(configScript());
  return parseBot(
    bot,
    Deno.readTextFileSync(abs),
    { secret, dataDir: dataDir() },
    abs.slice(0, abs.lastIndexOf("/")) || "/",
  );
}

async function check(args: string[]): Promise<number> {
  const { positional, opts } = flags(args);
  if (positional.length !== 1) throw new Error("Podaj ścieżkę do czujki.toml.");
  const { watches, broken } = loadFile(positional[0]);
  const secret = flotaSecrets(configScript());
  const installed = await installedEndpoints(unitPath());
  const installedRemote = installed
    ? await installedEnvironmentsCommand(unitPath())
    : undefined;
  const remoteCommand = t3EnvironmentsPath() ?? installedRemote;
  if (!installed) {
    console.log(
      "Usługa czujki nie jest zainstalowana (czujka-botow instaluj).",
    );
  }
  let problems = 0;
  for (const b of broken) {
    problems++;
    console.log(`${b.id}: BŁĄD (czujka wstrzymana) ${redact(b.error)}`);
  }
  for (const watch of watches) {
    console.log(
      `${watch.id}: ${watch.source.description}; wątek ${watch.thread}`,
    );
    for (const line of planLines(watch)) console.log(line);
    for (const key of watch.secretKeys) {
      try {
        await secret(key);
        console.log(`  ok    klucz ${key}`);
      } catch (error) {
        problems++;
        console.log(
          `  BŁĄD  ${
            redact(error instanceof Error ? error.message : String(error))
          }`,
        );
      }
    }
    problems += await checkNet(watch, installed);
    problems += await checkFile(watch);
    if (watch.environment) {
      problems += checkRemoteCommand(
        remoteCommand,
        installed ? installedRemote ?? null : undefined,
      );
    }
    if (opts.has("--bez-t3")) continue;
    if (watch.environment) {
      if (remoteCommand) {
        problems += await checkRemoteThread(watch.environment, remoteCommand);
        problems += await checkAnswerGuard([remoteCommand], [
          pinnedPaths(dataDir()).environments,
        ]);
      }
      continue;
    }
    const result = await new Deno.Command(t3Path(), {
      args: ["thread", "show", watch.thread, "--messages", "1"],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output().catch(() => undefined);
    if (result?.success) console.log(`  ok    wątek ${watch.thread}`);
    else {
      problems++;
      console.log(
        `  BŁĄD  nie znaleziono wątku ${watch.thread} (t3 thread show)`,
      );
    }
    problems += await checkAnswerGuard([
      t3Path(),
      ...(remoteCommand ? [remoteCommand] : []),
    ], Object.values(pinnedPaths(dataDir())));
  }
  if (!watches.length && !broken.length) {
    console.log("Plik nie zawiera czujek ([[czujka]]).");
  }
  console.log(problems ? `Problemów: ${problems}.` : "Wszystko w porządku.");
  return problems ? 1 : 0;
}

/**
 * Czy któreś z poleceń (w kolejności, w jakiej używa ich demon) potrafi
 * budzić bez odpowiadania na pytanie do użytkownika. Nic nie jest wysyłane.
 */
async function checkAnswerGuard(
  commands: string[],
  copies: string[],
): Promise<number> {
  let old = false;
  for (const command of commands) {
    const guard = await answerGuard(command);
    if (guard === "stare") old = true;
    if (guard !== "flaga") continue;
    console.log(`  ok    thread send zna --no-answer (${command})`);
    return 0;
  }
  for (const copy of copies) {
    if (!await sendsWithoutAnswering(copy)) continue;
    console.log(
      `  ok    thread send bez --no-answer, ale ta wersja T3 nie odpowiada na pytania (przypięta kopia ${copy})`,
    );
    return 0;
  }
  console.log(
    `  BŁĄD  ${NO_ANSWER_UNSUPPORTED}${
      old ? "; przypiętą kopię robi `czujka-botow instaluj`" : ""
    }`,
  );
  return 1;
}

/**
 * Czujka ze `srodowisko` budzi osobnym poleceniem T3 (CZUJKA_T3_SRODOWISKA);
 * zwykłego `CZUJKA_T3` do tego nie używamy. `installed`: wartość z
 * zainstalowanej usługi (`null` – usługa jej nie ma, `undefined` – brak usługi).
 */
function checkRemoteCommand(
  command: string | undefined,
  installed: string | null | undefined,
): number {
  if (!command) {
    console.log(
      "  BŁĄD  czujka ma srodowisko, a nie ustawiono CZUJKA_T3_SRODOWISKA (osobne polecenie T3, którego `thread send` zna --environment); bez niej demon tej czujki nie budzi. Ustaw zmienną i ponów `czujka-botow instaluj`",
    );
    return 1;
  }
  if (installed === null || (installed && installed !== command)) {
    console.log(
      `  BŁĄD  zainstalowana usługa ${
        installed === null
          ? "nie ma CZUJKA_T3_SRODOWISKA"
          : "używa innego CZUJKA_T3_SRODOWISKA"
      }; ponów \`czujka-botow instaluj\` z ustawioną zmienną`,
    );
    return 1;
  }
  console.log("  ok    polecenie T3 dla połączonych środowisk ustawione");
  return 0;
}

/**
 * Wątek w połączonym środowisku: `t3 thread show` widzi tylko lokalne wątki,
 * więc osobnym poleceniem (CZUJKA_T3_SRODOWISKA) sprawdzamy, czy środowisko
 * jest połączone i czy `thread send` zna `--environment`. Nic nie jest wysyłane.
 */
async function checkRemoteThread(
  environment: string,
  command: string,
): Promise<number> {
  let problems = 0;
  const run = (args: string[]) =>
    new Deno.Command(command, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output().catch(() => undefined);
  const list = await run(["environment", "list", "--json"]);
  let linked = false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(list?.stdout));
    linked = Array.isArray(parsed) &&
      parsed.some((e) => e?.environmentId === environment);
  } catch {
    // niżej jako błąd
  }
  if (linked) console.log(`  ok    środowisko ${environment} połączone`);
  else {
    problems++;
    console.log(
      `  BŁĄD  środowisko ${environment} nie jest połączone (t3 environment list)`,
    );
  }
  const help = await run(["thread", "send", "--help"]);
  if (new TextDecoder().decode(help?.stdout).includes("--environment")) {
    console.log("  ok    CZUJKA_T3_SRODOWISKA: thread send zna --environment");
  } else {
    problems++;
    console.log(
      "  BŁĄD  CZUJKA_T3_SRODOWISKA: thread send nie zna --environment (albo polecenie nie działa); tym poleceniem nie da się budzić wątku w innym środowisku",
    );
  }
  console.log("  uwaga istnienia wątku w innym środowisku nie sprawdzono");
  return problems;
}

/** Czy serwery czujki mieszczą się w `--allow-net` zainstalowanej usługi. */
async function checkNet(
  watch: Watch,
  installed: string[] | undefined,
): Promise<number> {
  let endpoints: string[];
  try {
    endpoints = await watch.source.endpoints();
  } catch (error) {
    console.log(
      `  BŁĄD  nie da się wyliczyć adresu serwera: ${
        redact(error instanceof Error ? error.message : String(error))
      }`,
    );
    return 1;
  }
  if (!installed || !endpoints.length) return 0;
  const missing = endpoints.filter((e) => !installed.includes(e));
  if (!missing.length) {
    console.log("  ok    serwer w uprawnieniach usługi");
    return 0;
  }
  console.log(
    "  BŁĄD  serwer tego konta nie jest w uprawnieniach zainstalowanej usługi; " +
      "ponów `czujka-botow instaluj`, żeby demon mógł się z nim łączyć",
  );
  return 1;
}

/** Źródło `plik`: czy ścieżka jest w katalogu bota (brak pliku to nie błąd). */
async function checkFile(watch: Watch): Promise<number> {
  if (!(watch.source instanceof FileSource)) return 0;
  try {
    const real = await watch.source.resolve();
    console.log(
      real
        ? "  ok    plik w katalogu bota"
        : "  uwaga pliku jeszcze nie ma; czujka zacznie go czytać, gdy powstanie",
    );
    return 0;
  } catch (error) {
    console.log(
      `  BŁĄD  ${
        redact(error instanceof Error ? error.message : String(error))
      }`,
    );
    return 1;
  }
}

async function test(args: string[]): Promise<number> {
  const { positional, opts } = flags(args);
  if (positional.length !== 1) throw new Error("Podaj ścieżkę do czujki.toml.");
  const count = Number(opts.get("--ostatnie") ?? 5);
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    throw new Error("--ostatnie: 1–50");
  }
  const only = opts.get("--czujka");
  const file = loadFile(positional[0]);
  const pick = (id: string) => !only || id.endsWith(`/${only}`);
  const broken = file.broken.filter((b) => pick(b.id));
  if (broken.length) throw new Error(broken.map((b) => b.error).join("\n"));
  const watches = file.watches.filter((w) => pick(w.id));
  if (!watches.length) throw new Error("Brak pasujących czujek.");
  const pauseAt = opts.get("--cisza-na");
  if (typeof pauseAt === "string") return showPauses(watches, pauseAt);
  for (const watch of watches) {
    const calendar = watch.source.calendar;
    if (calendar) {
      console.log(
        `== ${watch.id} (najbliższe terminy, bez budzenia i bez zmiany stanu)`,
      );
      let event = calendar.next(Date.now());
      const first = event.item;
      for (let n = 0; n < count; n++) {
        if (n) event = calendar.next(event.at + 1);
        console.log(`  ${eventLine(watch, event.at, event.expires)}`);
      }
      console.log("\n-- przykład wiadomości na pierwszy termin:\n");
      console.log(formatMessage({
        watchId: watch.id,
        deliveryId: "test",
        instruction: watch.instruction,
        origin: { kind: watch.source.description, parts: [] },
        matches: [{ item: first, verdicts: [] }],
        notes: [],
      }));
      continue;
    }
    console.log(
      `== ${watch.id} (ostatnie ${count}, bez budzenia i bez zmiany stanu${
        watch.quiet || watch.pauses ? "; cisza nie wstrzymuje testu" : ""
      })`,
    );
    // Stan okien teraz: test ich nie respektuje, ale pokazuje, co zrobiłby demon.
    if (watch.pauses?.length) {
      const now = Date.now();
      const lines = pauseLines(watch, now);
      if (!lines.some((l) => l.includes("TRWA CISZA"))) {
        lines.splice(1, 0, nowLine(watch, now));
      }
      for (const line of lines) console.log(line);
    }
    const matches = [];
    const dry = watch.source.dryRun ? await watch.source.dryRun() : undefined;
    for (const line of dry?.lines ?? []) console.log(line);
    for (const item of dry?.items ?? await watch.source.recent(count)) {
      const chain = await runChain(watch.filters, item);
      console.log(
        `${chain.pass ? "PASUJE   " : "pominięty"} ${item.ref} «${
          clean(
            item.fields.temat ?? item.fields.tresc ?? item.fields.od ?? "",
            80,
          )
        }»`,
      );
      console.log(
        `          ${
          chain.verdicts.map((v) => v.label).join("; ") || "bez filtrów"
        }`,
      );
      if (chain.pass) matches.push({ item, verdicts: chain.verdicts });
    }
    if (matches.length) {
      console.log("\n-- wiadomość, którą dostałby bot:\n");
      console.log(formatMessage({
        watchId: watch.id,
        deliveryId: "test",
        instruction: watch.instruction,
        origin: { kind: watch.source.description, parts: [] },
        matches,
        notes: [],
      }));
    }
  }
  return 0;
}

async function status(): Promise<number> {
  const store = new StateStore(dataDir());
  const state = await store.load(false);
  const heartbeat = await store.lastBeat();
  const beat = heartbeat ? Date.parse(heartbeat) : 0;
  const alive = Date.now() - beat < 3 * 60_000;
  console.log(
    `Demon: ${alive ? "działa" : "nie działa lub nie odpowiada"} (puls: ${
      heartbeat ?? "brak"
    })`,
  );
  if (state.dirError) console.log(`BŁĄD katalogu botów: ${state.dirError}`);
  for (const [bot, error] of Object.entries(state.files)) {
    console.log(`BŁĄD pliku ${bot}/czujki.toml: ${error}`);
  }
  // Konto i wątek z plików (bez sekretów): każdy bot może wskazać dowolne, więc warto patrzeć.
  const noSecrets = () => Promise.reject(new Error("bez sekretów"));
  const scans = await scanBots(botsDir(), {
    secret: noSecrets,
    dataDir: dataDir(),
  }).catch(
    () => [],
  );
  const watches = new Map(
    scans.flatMap((s) => s.watches).map((w) => [w.id, w]),
  );
  const broken = new Map(
    scans.flatMap((s) => s.broken).map((b) => [b.id, b.error]),
  );
  const ids = [
    ...new Set([
      ...watches.keys(),
      ...broken.keys(),
      ...Object.keys(state.watches),
    ]),
  ];
  for (const id of ids.sort()) {
    const ws = state.watches[id];
    const watch = watches.get(id);
    console.log(id);
    const error = broken.get(id);
    if (error) console.log(`  BŁĄD czujki (wstrzymana): ${redact(error)}`);
    if (watch) {
      console.log(
        `  ${watch.source.description}; wątek ${watch.thread}${
          watch.environment ? ` (środowisko ${watch.environment})` : ""
        }`,
      );
      for (const line of planLines(watch)) console.log(line);
      for (const line of await watch.source.report?.() ?? []) {
        console.log(`  ${line}`);
      }
    }
    console.log(
      `  ostatni przebieg: ${ws?.lastRun ?? "—"}, ostatnie wybudzenie: ${
        ws?.lastWake ?? "—"
      }`,
    );
    console.log(
      `  następny: ${
        ws?.next
          ? new Date(ws.next).toISOString()
          : watch?.source.calendar
          ? "jeszcze nie zaplanowano"
          : "zaraz"
      }`,
    );
    if (ws?.error) {
      console.log(`  błąd (${ws.failures}× z rzędu): ${ws.error}`);
    }
  }
  for (const d of state.deliveries) {
    console.log(
      `Wybudzenie ${d.id} dla ${d.watch} czeka od ${
        new Date(d.created).toISOString()
      } (prób: ${d.attempts}, następna: ${new Date(d.next).toISOString()}${
        d.expires !== undefined
          ? `, ważne do ${new Date(d.expires).toISOString()}`
          : ""
      })${
        d.awaitsAnswer !== undefined
          ? `: wątek od ${
            new Date(d.awaitsAnswer).toISOString()
          } czeka na odpowiedź użytkownika na pytanie; nic nie wysłano, to nie awaria`
          : d.error
          ? `: ${d.error}`
          : ""
      }`,
    );
  }
  if (state.deliveries.length) {
    console.log(
      "Demon ponawia do końca ważności lub bez końca. Porzucić: zatrzymaj usługę, potem `czujka-botow porzuc <id>`.",
    );
  }
  if (!ids.length && !Object.keys(state.files).length) {
    console.log("Brak czujek.");
  }
  return 0;
}

/** Blokada demona; `undefined`, gdy trzyma ją działający demon. */
async function tryLock(ms: number): Promise<Deno.FsFile | undefined> {
  const dir = dataDir();
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = await Deno.open(`${dir}/czujka.lock`, {
    create: true,
    write: true,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gaveUp = false;
  const pending = lock.lock(true).then(() => {
    if (!gaveUp) return true;
    // Spóźnione przejęcie po rezygnacji: od razu oddać blokadę.
    lock.close();
    return false;
  });
  const locked = await Promise.race([
    pending,
    new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms))),
  ]);
  clearTimeout(timer);
  if (!locked) gaveUp = true;
  return locked ? lock : undefined;
}

async function abandon(args: string[]): Promise<number> {
  const { positional } = flags(args);
  if (positional.length !== 1) throw new Error("Podaj ID wybudzenia.");
  const lock = await tryLock(1_000);
  if (!lock) {
    throw new Error(
      "Demon działa. Zatrzymaj usługę (systemctl --user stop czujka-botow), potem ponów.",
    );
  }
  const store = new StateStore(dataDir());
  const state = await store.load(false);
  const left = state.deliveries.filter((d) => d.id !== positional[0]);
  if (left.length === state.deliveries.length) {
    throw new Error(`Nie ma wybudzenia ${positional[0]}.`);
  }
  state.deliveries = left;
  await store.save(state);
  console.log(`Porzucono wybudzenie ${positional[0]}.`);
  return 0;
}

async function daemon(): Promise<number> {
  const lock = await tryLock(3_000);
  if (!lock) {
    console.error("Czujka już działa (blokada zajęta).");
    return 2;
  }
  const dir = dataDir();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    Deno.addSignalListener(signal, () => {
      console.log(`czujka: ${signal}, koniec`);
      Deno.exit(0);
    });
  }
  const secret = flotaSecrets(configScript());
  await new Daemon({
    botsDir: botsDir(),
    store: new StateStore(dir),
    wake: t3Waker(t3Path(), t3EnvironmentsPath(), {
      copies: pinnedPaths(dir),
    }),
    deps: { secret, dataDir: dir },
  }).run(new AbortController().signal);
  return 0;
}

async function installCmd(args: string[]): Promise<number> {
  const { opts } = flags(args);
  const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  const imap = opts.get("--imap");
  const endpoints = new Set(
    typeof imap === "string" ? imap.split(",").filter(Boolean) : [],
  );
  const secret = flotaSecrets(configScript());
  const readPaths = new Set<string>();
  const remote: string[] = [];
  for (const scan of await scanBots(botsDir(), { secret })) {
    if (scan.error) {
      console.log(`Pominięto ${scan.path}: ${redact(scan.error)}`);
    }
    for (const b of scan.broken) {
      console.log(`Pominięto ${b.id}: ${redact(b.error)}`);
    }
    for (const watch of scan.watches) {
      if (watch.environment) remote.push(watch.id);
      try {
        for (const e of await watch.source.endpoints()) endpoints.add(e);
        for (const r of watch.source.readPaths?.() ?? []) readPaths.add(r);
      } catch (error) {
        console.log(
          `Pominięto ${watch.id}: ${
            redact(error instanceof Error ? error.message : String(error))
          }`,
        );
      }
    }
  }
  if (!endpoints.size) {
    console.log(
      "Uwaga: żadna czujka nie wskazuje serwera (poczta, Zulip, Forgejo); po dodaniu czujek ponów `czujka-botow instaluj`.",
    );
  }
  const t3Environments = t3EnvironmentsPath();
  if (remote.length && !t3Environments) {
    console.log(
      `Uwaga: czujki ze srodowisko (${
        remote.join(", ")
      }) nie będą budzić: nie ustawiono CZUJKA_T3_SRODOWISKA (osobne polecenie T3 z thread send --environment).`,
    );
  }
  const unit = await install({
    repo,
    unitDir: String(opts.get("--katalog") ?? `${home()}/.config/systemd/user`),
    binDir: String(opts.get("--bin") ?? `${home()}/.local/bin`),
    deno: Deno.execPath(),
    botsDir: botsDir(),
    dataDir: dataDir(),
    t3: t3Path(),
    ...(t3Environments ? { t3Environments } : {}),
    configScript: configScript(),
    endpoints: [...endpoints],
    readPaths: [...readPaths],
    start: !opts.has("--bez-uruchamiania"),
  });
  console.log(
    `Zapisano ${unit} (serwerów w uprawnieniach: ${endpoints.size}; pliki czujek typu plik czyta z katalogu botów).`,
  );
  if (opts.has("--bez-uruchamiania")) {
    console.log("Usługi nie uruchomiono (--bez-uruchamiania).");
  }
  return 0;
}

export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  switch (command) {
    case "demon":
      return await daemon();
    case "sprawdz":
      return await check(rest);
    case "test":
      return await test(rest);
    case "status":
      return await status();
    case "porzuc":
      return await abandon(rest);
    case "instaluj":
      return await installCmd(rest);
    case undefined:
    case "pomoc":
    case "--help":
    case "-h":
      console.log(USAGE);
      return command === undefined ? 1 : 0;
    default:
      console.error(`Nieznane polecenie: ${command}\n\n${USAGE}`);
      return 1;
  }
}

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (error) {
    console.error(
      `czujka: ${
        redact(error instanceof Error ? error.message : String(error))
      }`,
    );
    Deno.exit(1);
  }
}
