/** `czujka-botow instaluj`: jednostka systemd użytkownika z wąskimi uprawnieniami Deno. */

import { NAZWA } from "./paths.ts";
import { pin, pinnedPaths } from "./pinned.ts";

/** Pierwsza linia jednostki; tylko jednostkę z nim `instaluj` wolno nadpisać. */
export const UNIT_MARKER =
  `# ${NAZWA}: zapisane przez \`${NAZWA} instaluj\`; nie edytuj ręcznie`;

export interface InstallOptions {
  repo: string;
  unitDir: string;
  binDir: string;
  deno: string;
  botsDir: string;
  dataDir: string;
  t3: string;
  /** Osobne polecenie T3 z `--environment` (CZUJKA_T3_SRODOWISKA), opcjonalne. */
  t3Environments?: string;
  configScript: string;
  /** Pary host:port skrzynek (z kont w czujki.toml i z flagi --imap). */
  endpoints: string[];
  /** Dodatkowe katalogi tylko do odczytu (np. cache limitów T3). */
  readPaths?: string[];
  start: boolean;
  /** Uruchamia polecenie; domyślnie Deno.Command, w testach atrapa. */
  exec?: (command: string, args: string[]) => Promise<void>;
}

export const JEV_ENDPOINT = "api.typesafe.ai:443";
const ENDPOINT = /^[A-Za-z0-9.-]+:[0-9]{1,5}$/;
const ENV = [
  "HOME",
  "XDG_DATA_HOME",
  "CZUJKA_BOTY",
  "CZUJKA_DANE",
  "CZUJKA_T3",
  "CZUJKA_T3_SRODOWISKA",
  "CZUJKA_FLOTA_CONFIG_TS",
];

/** Cytowanie argumentu dla ExecStart/Environment w systemd. */
export function systemdQuote(arg: string): string {
  if (/\p{Cc}/u.test(arg)) {
    throw new Error("Niedozwolony znak w ścieżce.");
  }
  const escaped = arg.replaceAll("%", "%%");
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(escaped)) return escaped;
  return `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function readPaths(o: InstallOptions): string[] {
  const out = [...new Set(o.readPaths ?? [])].sort();
  for (const path of out) {
    if (!path.startsWith("/") || /[,\p{Cc}]/u.test(path)) {
      throw new Error(`Nieprawidłowa ścieżka do odczytu: ${path}`);
    }
  }
  return out;
}

function environmentsCommand(o: InstallOptions): string[] {
  const path = o.t3Environments;
  if (path === undefined) return [];
  if (!path.startsWith("/") || /[,\p{Cc}]/u.test(path)) {
    throw new Error(`Nieprawidłowa ścieżka CZUJKA_T3_SRODOWISKA: ${path}`);
  }
  return [path];
}

/** `copies`: przypięte kopie poleceń T3, które udało się zrobić. */
export function denoArgs(o: InstallOptions, copies: string[] = []): string[] {
  for (const e of o.endpoints) {
    if (!ENDPOINT.test(e)) {
      throw new Error(`Nieprawidłowy adres host:port: ${e}`);
    }
  }
  const net = [...new Set([JEV_ENDPOINT, ...o.endpoints])];
  return [
    "run",
    "--no-prompt",
    "--cached-only",
    "--frozen",
    `--config=${o.repo}/deno.json`,
    `--allow-read=${[o.botsDir, o.dataDir, ...readPaths(o)].join(",")}`,
    `--allow-write=${o.dataDir}`,
    `--allow-net=${net.join(",")}`,
    `--allow-run=${
      [o.t3, ...environmentsCommand(o), ...copies, o.configScript].join(",")
    }`,
    `--allow-env=${ENV.join(",")}`,
    `${o.repo}/src/main.ts`,
    "demon",
  ];
}

export function unitText(o: InstallOptions, copies: string[] = []): string {
  const denoDir = o.deno.slice(0, o.deno.lastIndexOf("/"));
  const env = {
    PATH: `${denoDir}:/usr/local/bin:/usr/bin:/bin`,
    CZUJKA_BOTY: o.botsDir,
    CZUJKA_DANE: o.dataDir,
    CZUJKA_T3: o.t3,
    ...(o.t3Environments ? { CZUJKA_T3_SRODOWISKA: o.t3Environments } : {}),
    CZUJKA_FLOTA_CONFIG_TS: o.configScript,
  };
  return [
    UNIT_MARKER,
    "[Unit]",
    `Description=${NAZWA}: demon budzący boty T3 (czujki.toml)`,
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${systemdQuote(o.repo)}`,
    ...Object.entries(env).map(([k, v]) =>
      `Environment=${systemdQuote(`${k}=${v}`)}`
    ),
    `ExecStart=${[o.deno, ...denoArgs(o, copies)].map(systemdQuote).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=10",
    "RestartPreventExitStatus=2",
    "NoNewPrivileges=yes",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

async function defaultExec(command: string, args: string[]): Promise<void> {
  const result = await new Deno.Command(command, { args, stdin: "null" })
    .output();
  if (!result.success) {
    throw new Error(
      `${command} ${args[0]} zakończył się kodem ${result.code}.`,
    );
  }
}

/** Odmawia, gdy pod nazwą jednostki leży plik, którego nie zapisał ten demon. */
async function assertOwnUnit(unit: string): Promise<void> {
  let text: string;
  try {
    text = await Deno.readTextFile(unit);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  if (text.split("\n", 1)[0] !== UNIT_MARKER) {
    throw new Error(
      `${unit} istnieje, ale nie pochodzi od \`${NAZWA} instaluj\`; nie nadpisuję go. ` +
        "Usuń go albo zmień nazwę ręcznie, jeśli na pewno jest zbędny.",
    );
  }
}

/**
 * Odmawia, gdy pod nazwą polecenia leży coś innego niż dowiązanie do `target`.
 * Zwraca `true`, gdy właściwe dowiązanie już jest.
 */
async function assertOwnLink(link: string, target: string): Promise<boolean> {
  let current: string;
  try {
    current = await Deno.readLink(link);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw new Error(
      `${link} istnieje i nie jest dowiązaniem; nie nadpisuję go.`,
    );
  }
  if (current !== target) {
    throw new Error(
      `${link} wskazuje na ${current}, nie na ${target}; nie nadpisuję go. ` +
        "Usuń je ręcznie, jeśli na pewno jest zbędne.",
    );
  }
  return true;
}

/** Zwraca ścieżkę zapisanej jednostki. */
export async function install(o: InstallOptions): Promise<string> {
  const exec = o.exec ?? defaultExec;
  const unit = `${o.unitDir}/${NAZWA}.service`;
  const link = `${o.binDir}/${NAZWA}`;
  const target = `${o.repo}/bin/${NAZWA}`;
  // Najpierw sprawdzenie, potem cokolwiek innego: cudzej jednostki ani
  // dowiązania nie ruszamy.
  await assertOwnUnit(unit);
  const linkOk = await assertOwnLink(link, target);
  await exec(o.deno, [
    "cache",
    "--frozen",
    `--config=${o.repo}/deno.json`,
    `${o.repo}/src/main.ts`,
  ]);
  const pinned = pinnedPaths(o.dataDir);
  const copies: string[] = [];
  if (await pin(o.t3, pinned.t3)) copies.push(pinned.t3);
  if (await pin(o.t3Environments ?? "", pinned.environments)) {
    copies.push(pinned.environments);
  }
  await Deno.mkdir(o.unitDir, { recursive: true });
  await Deno.writeTextFile(unit, unitText(o, copies));
  if (!linkOk) {
    await Deno.mkdir(o.binDir, { recursive: true });
    await Deno.symlink(target, link);
  }
  if (o.start) {
    await exec("systemctl", ["--user", "daemon-reload"]);
    // Zawsze restart: jednostka mogła się zmienić wcześniej (`--bez-uruchamiania`,
    // przerwana instalacja), a `enable --now` działającego demona nie restartuje.
    // `restart` uruchamia też usługę, która stoi.
    await exec("systemctl", ["--user", "enable", `${NAZWA}.service`]);
    await exec("systemctl", ["--user", "restart", `${NAZWA}.service`]);
  }
  return unit;
}

/** Pary host:port z `--allow-net` zapisanej jednostki; `undefined`, gdy jej nie ma. */
export async function installedEndpoints(
  unit: string,
): Promise<string[] | undefined> {
  let text: string;
  try {
    text = await Deno.readTextFile(unit);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  const match = /--allow-net=([^\s"]+)/.exec(text);
  return match ? match[1].split(",") : [];
}

/** CZUJKA_T3_SRODOWISKA zapisana w zainstalowanej jednostce (albo brak). */
export async function installedEnvironmentsCommand(
  unit: string,
): Promise<string | undefined> {
  let text: string;
  try {
    text = await Deno.readTextFile(unit);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("Environment=")) continue;
    const value = systemdUnquote(line.slice("Environment=".length));
    if (value?.startsWith("CZUJKA_T3_SRODOWISKA=")) {
      return value.slice("CZUJKA_T3_SRODOWISKA=".length);
    }
  }
  return undefined;
}

/**
 * Odwrotność {@link systemdQuote} (dla wartości, które sami zapisaliśmy):
 * zdejmuje cudzysłów, odwraca `\\` i `\"`, potem `%%`. Nieznana postać → `undefined`.
 */
export function systemdUnquote(text: string): string | undefined {
  let out = text;
  if (text.startsWith('"')) {
    if (text.length < 2 || !text.endsWith('"')) return undefined;
    out = "";
    const inner = text.slice(1, -1);
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === '"') return undefined;
      if (ch === "\\") {
        const next = inner[++i];
        if (next !== "\\" && next !== '"') return undefined;
        out += next;
      } else out += ch;
    }
  } else if (/[\s"\\]/.test(text)) return undefined;
  return out.replaceAll("%%", "%");
}
