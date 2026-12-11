/**
 * Budzenie bota: `t3 thread send <wątek> - --json`, treść przez stdin.
 * Wątek w połączonym środowisku idzie osobnym poleceniem (`environments`)
 * z `--environment <id>`; bez niego wybudzenie się nie udaje (i czeka w
 * kolejce), a nigdy nie trafia do lokalnego wątku o tym samym identyfikatorze.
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

export function t3Waker(
  t3Path: string,
  environmentsPath?: string,
  timeoutMs = 60_000,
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
    // Odmowy połączonego środowiska (`Linked environment <id>: …`) przychodzą
    // z niezerowym kodem: zwykły błąd dostawy, ponawiany jak każdy inny.
    const child = new Deno.Command(environment ? environmentsPath! : t3Path, {
      args: [
        "thread",
        "send",
        ...(environment ? ["--environment", environment] : []),
        thread,
        "-",
        "--json",
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(timeoutMs),
    }).spawn();
    const writer = child.stdin.getWriter();
    try {
      await writer.write(new TextEncoder().encode(text));
    } finally {
      await writer.close().catch(() => {});
    }
    const output = await child.output();
    if (!output.success) {
      const stderr =
        new TextDecoder().decode(output.stderr).trim().split("\n").pop() ?? "";
      throw new Error(
        `t3 thread send zakończył się kodem ${output.code}${
          output.signal ? ` (${output.signal})` : ""
        }: ` +
          redact(stderr).slice(0, 200),
      );
    }
    try {
      JSON.parse(new TextDecoder().decode(output.stdout));
    } catch {
      throw new Error("t3 thread send zwrócił nieczytelny wynik.");
    }
  };
}
