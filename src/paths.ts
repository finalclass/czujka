/** Ścieżki demona; wszystkie da się zmienić zmiennymi CZUJKA_*. */

/**
 * Nazwa instalacji: polecenie, jednostka systemd i katalog danych. Inna niż
 * `czujka`, bo pod tą nazwą bywa zainstalowany starszy, niezależny program.
 */
export const NAZWA = "czujka-botow";

function env(name: string): string | undefined {
  try {
    return Deno.env.get(name) || undefined;
  } catch {
    return undefined;
  }
}

export function home(): string {
  const value = env("HOME");
  if (!value) throw new Error("Brak zmiennej HOME.");
  return value;
}

export function botsDir(): string {
  return env("CZUJKA_BOTY") ?? `${home()}/.t3/boty`;
}

export function dataDir(): string {
  return env("CZUJKA_DANE") ??
    `${env("XDG_DATA_HOME") ?? `${home()}/.local/share`}/${NAZWA}`;
}

export function t3Path(): string {
  return env("CZUJKA_T3") ?? `${home()}/.local/bin/t3`;
}

/**
 * Osobne, opcjonalne polecenie T3 do wątków w połączonych środowiskach
 * (`t3 thread send --environment`). Bez domyślnej wartości: gdy nie ustawiono,
 * czujki ze `srodowisko` nie budzą nikogo (zwykłe `CZUJKA_T3` nie dostaje
 * `--environment`).
 */
export function t3EnvironmentsPath(): string | undefined {
  return env("CZUJKA_T3_SRODOWISKA");
}

/** Zainstalowana jednostka systemd (do sprawdzania uprawnień sieciowych). */
export function unitPath(): string {
  return env("CZUJKA_JEDNOSTKA") ??
    `${home()}/.config/systemd/user/${NAZWA}.service`;
}

/** Skrypt skilla `config` Floty: pierwszy istniejący. */
export function configScript(): string {
  const explicit = env("CZUJKA_FLOTA_CONFIG_TS");
  if (explicit) return explicit;
  const candidates = [
    `${home()}/.agents/skills/config/config.ts`,
    `${home()}/.claude/skills/config/config.ts`,
  ];
  for (const path of candidates) {
    try {
      if (Deno.statSync(path).isFile) return path;
    } catch {
      // następny
    }
  }
  return candidates[0];
}
