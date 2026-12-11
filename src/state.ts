/** Stan demona w jednym pliku JSON, zapisywany atomowo (plik tymczasowy + rename). */

export interface WatchState {
  fingerprint: string;
  cursor: unknown;
  lastRun?: string;
  lastWake?: string;
  /** Najbliższy przebieg (ms od epoki). */
  next: number;
  failures: number;
  error?: string;
}

export interface Delivery {
  id: string;
  watch: string;
  thread: string;
  text: string;
  created: number;
  attempts: number;
  next: number;
  error?: string;
}

export interface State {
  version: 1;
  watches: Record<string, WatchState>;
  deliveries: Delivery[];
  /** Błędy plików czujki.toml, klucz: katalog bota. */
  files: Record<string, string>;
  heartbeat?: string;
}

export function emptyState(): State {
  return { version: 1, watches: {}, deliveries: [], files: {} };
}

export class StateStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(readonly dir: string) {}

  get path(): string {
    return `${this.dir}/stan.json`;
  }

  async load(): Promise<State> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return emptyState();
      throw error;
    }
    const state = JSON.parse(text) as State;
    if (state?.version !== 1) {
      throw new Error(`Nieznana wersja stanu w ${this.path}.`);
    }
    return { ...emptyState(), ...state };
  }

  /** Zapisy idą po kolei; każdy zapisuje cały stan naraz. */
  save(state: State): Promise<void> {
    const text = JSON.stringify(state, null, 2) + "\n";
    const run = this.queue.then(async () => {
      await Deno.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.tmp`;
      await Deno.writeTextFile(tmp, text, { mode: 0o600 });
      await Deno.rename(tmp, this.path);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
