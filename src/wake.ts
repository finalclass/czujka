/**
 * Budzenie bota: `t3 thread send <wątek> - --json`, treść przez stdin.
 * Wątek w połączonym środowisku idzie osobnym poleceniem (`environments`)
 * z `--environment <id>`; bez niego wybudzenie się nie udaje (i czeka w
 * kolejce), a nigdy nie trafia do lokalnego wątku o tym samym identyfikatorze.
 * Wybudzenie nigdy nie odpowiada na pytanie do użytkownika (`--no-answer`).
 */
import { redact } from "./secrets.ts";

export type Waker = (
  thread: string,
  text: string,
  environment?: string,
) => Promise<void>;

const THREAD = /^[A-Za-z0-9._:%-]+$/;

export function validThread(id: string): boolean {
  return THREAD.test(id) && !id.startsWith("-") && id.length <= 200;
}

const ENVIRONMENT = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

export function validEnvironment(id: unknown): id is string {
  return typeof id === "string" && ENVIRONMENT.test(id);
}

export const NO_ENVIRONMENTS_COMMAND =
  "brak CZUJKA_T3_SRODOWISKA: wątku w połączonym środowisku nie budzę (zwykłe polecenie T3 nie zna --environment)";

/** Kod `thread send --no-answer`: wątek czeka na odpowiedź, nic nie wysłano. */
const AWAITS_ANSWER_CODE = 4;

/** Przypięta kopia odmówiła: pliki T3 się zmieniły, nic nie uruchomiono. */
const CHANGED_CODE = 126;

/** Wątek czeka na odpowiedź użytkownika na pytanie; nic nie wysłano. */
export class AwaitsAnswerError extends Error {
  constructor() {
    super("wątek czeka na odpowiedź użytkownika na pytanie; nic nie wysłano");
  }
}

export const NO_ANSWER_UNSUPPORTED =
  "polecenie T3 nie zna --no-answer i nie ma przypiętej kopii wersji, która na pewno nie odpowie wybudzeniem na pytanie do użytkownika; wybudzenie czeka na polecenie T3 z tą flagą";

/** Odrzucenie flagi przy odczycie argumentów: polecenie nic nie zrobiło. */
const REJECTED = /unrecognized flag: --no-answer\b/i;

/**
 * Czy to wersja T3 sprzed 0.1.16, której `thread send` nigdy nie odpowiada na
 * pytania. Tylko dokładny, znany zapis: każdy inny traktujemy jak nową wersję.
 */
export function neverAnswers(version: string): boolean {
  const match = /^(?:t3 )?v?0\.1\.(\d{1,4})$/.exec(version.trim());
  return match !== null && Number(match[1]) < 16;
}

interface Output {
  success: boolean;
  code: number;
  signal: Deno.Signal | null;
  stdout: string;
  stderr: string;
}

async function run(
  command: string,
  args: string[],
  timeoutMs: number,
  stdin = "",
): Promise<Output> {
  const child = new Deno.Command(command, {
    args,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(timeoutMs),
  }).spawn();
  const done = child.output();
  // Polecenie może skończyć się przed odczytem treści (np. nieznana flaga):
  // o wyniku decyduje wtedy jego kod, a nie zerwany potok.
  let broken: unknown;
  const writer = child.stdin.getWriter();
  try {
    if (stdin) await writer.write(new TextEncoder().encode(stdin));
  } catch (error) {
    broken = error;
  } finally {
    await writer.close().catch(() => {});
  }
  const output = await done;
  if (output.success && broken !== undefined) throw broken;
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  return {
    success: output.success,
    code: output.code,
    signal: output.signal,
    stdout: text(output.stdout),
    stderr: text(output.stderr),
  };
}

/** Czy wersja tego polecenia nigdy nie odpowiada na pytania. */
export async function sendsWithoutAnswering(
  command: string,
  timeoutMs = 60_000,
): Promise<boolean> {
  try {
    const version = await run(command, ["--version"], timeoutMs);
    return version.success && neverAnswers(version.stdout);
  } catch {
    return false;
  }
}

/**
 * Jak polecenie T3 chroni pytania do użytkownika: `flaga` – zna `--no-answer`,
 * `stare` – nie zna, ale jego wersja nie odpowiada na pytania (budzi tylko
 * przypięta kopia), `brak` – nie wolno nim budzić. Tylko do `sprawdz`; niczego
 * nie wysyła.
 */
export async function answerGuard(
  command: string,
  timeoutMs = 60_000,
): Promise<"flaga" | "stare" | "brak"> {
  try {
    const help = await run(command, ["thread", "send", "--help"], timeoutMs);
    if (help.success && help.stdout.includes("--no-answer")) return "flaga";
  } catch {
    return "brak";
  }
  return await sendsWithoutAnswering(command, timeoutMs) ? "stare" : "brak";
}

/**
 * Każda wysyłka idzie najpierw z `--no-answer`. Obsługi flagi nie zapamiętujemy:
 * polecenie, które jej nie zna, odrzuca ją przed wysłaniem czegokolwiek, więc
 * po podmianie CLI flaga działa od najbliższej próby.
 *
 * Bez flagi wysyła tylko przypięta kopia (`pinned.ts`) wersji, która nigdy nie
 * odpowiada na pytania ({@link neverAnswers}). Samego polecenia nigdy tak nie
 * wołamy: aktualizacja mogłaby je podmienić między odczytem wersji a wysyłką.
 */
export function t3Waker(
  t3Path: string,
  environmentsPath?: string,
  { copies = {}, timeoutMs = 60_000, log = console.error }: {
    /** Przypięte kopie obu poleceń; pliku może nie być. */
    copies?: { t3?: string; environments?: string };
    timeoutMs?: number;
    log?: (line: string) => void;
  } = {},
): Waker {
  return async (thread, text, environment) => {
    if (!validThread(thread)) {
      throw new Error("Nieprawidłowy identyfikator wątku.");
    }
    if (environment !== undefined && !validEnvironment(environment)) {
      throw new Error("Nieprawidłowy identyfikator środowiska.");
    }
    if (environment !== undefined && !environmentsPath) {
      throw new Error(NO_ENVIRONMENTS_COMMAND);
    }
    const send = (command: string, flag: string[]) =>
      run(
        command,
        [
          "thread",
          "send",
          ...(environment ? ["--environment", environment] : []),
          ...flag,
          thread,
          "-",
          "--json",
        ],
        timeoutMs,
        text,
      );
    // Lokalny wątek: gdy zwykłe polecenie T3 nie ma bezpiecznej wysyłki
    // (wydanie bez łatki forka), budzi go polecenie dla połączonych środowisk,
    // wołane bez --environment.
    const commands = environment !== undefined
      ? [environmentsPath!]
      : [...new Set([t3Path, ...(environmentsPath ? [environmentsPath] : [])])];
    const finish = (output: Output) => {
      // Odmowy połączonego środowiska (`Linked environment <id>: …`) przychodzą
      // z niezerowym kodem: zwykły błąd dostawy, ponawiany jak każdy inny.
      if (!output.success) {
        const stderr = output.stderr.trim().split("\n").pop() ?? "";
        throw new Error(
          `t3 thread send zakończył się kodem ${output.code}${
            output.signal ? ` (${output.signal})` : ""
          }: ` +
            redact(stderr).slice(0, 200),
        );
      }
      // Kod 0 to wysłana wiadomość: błąd dostawy wysłałby ją drugi raz.
      try {
        JSON.parse(output.stdout);
      } catch {
        log(
          "t3 thread send zwrócił nieczytelny wynik, ale zakończył się kodem 0: wiadomość wysłana, nie ponawiam",
        );
      }
    };
    for (const command of commands) {
      const output = await send(command, ["--no-answer"]);
      if (output.code === AWAITS_ANSWER_CODE) throw new AwaitsAnswerError();
      if (
        !output.success && REJECTED.test(`${output.stdout}\n${output.stderr}`)
      ) continue;
      return finish(output);
    }
    // Żadne polecenie nie zna flagi. Kopia sprawdza tożsamość plików przy
    // każdym uruchomieniu, więc wersja i wysyłka dotyczą tych samych plików.
    const pinned = environment !== undefined
      ? [copies.environments]
      : [copies.t3, copies.environments];
    for (const copy of pinned) {
      if (!copy || !await sendsWithoutAnswering(copy, timeoutMs)) continue;
      const output = await send(copy, []);
      if (output.code === CHANGED_CODE) continue;
      return finish(output);
    }
    throw new Error(NO_ANSWER_UNSUPPORTED);
  };
}
