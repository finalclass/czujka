/** Pętla demona: wczytuje pliki botów, uruchamia należne czujki, doręcza wybudzenia. */
import { type Deps, parseBotFile, type Watch } from "./config.ts";
import { runChain } from "./filters/filter.ts";
import { formatMessage, type Match } from "./message.ts";
import { redact } from "./secrets.ts";
import type { State, StateStore, WatchState } from "./state.ts";
import type { Waker } from "./wake.ts";

export const ITEM_LIMIT = 50;
export const TICK_MS = 5_000;
const DELIVERY_TTL_MS = 24 * 3_600_000;

export interface DaemonOptions {
  botsDir: string;
  store: StateStore;
  wake: Waker;
  deps: Deps;
  now?: () => number;
  log?: (line: string) => void;
  newId?: () => string;
}

interface BotFile {
  stamp: string;
  watches: Watch[];
  error?: string;
}

/** 1 min, 2, 4 … najwyżej 30 min. */
export function backoff(failures: number, baseMs = 60_000): number {
  return Math.min(30 * 60_000, baseMs * 2 ** Math.max(0, failures - 1));
}

function message(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(
    0,
    500,
  );
}

export class Daemon {
  state!: State;
  private readonly files = new Map<string, BotFile>();
  private readonly running = new Map<string, Promise<void>>();
  private delivering: Promise<void> | undefined;
  private lastBeat = 0;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly newId: () => string;

  constructor(private readonly options: DaemonOptions) {
    this.now = options.now ?? Date.now;
    const log = options.log ?? ((line: string) => console.log(line));
    this.log = (line) => log(redact(line));
    this.newId = options.newId ?? (() => crypto.randomUUID().slice(0, 8));
  }

  async start(): Promise<void> {
    this.state = await this.options.store.load();
  }

  watches(): Watch[] {
    return [...this.files.values()].flatMap((f) => f.watches);
  }

  /** Jedno tyknięcie; czeka na wszystko, co uruchomiło (wygodne w testach). */
  async tick(): Promise<void> {
    await this.reload();
    this.startDue();
    await Promise.all(this.running.values());
    await this.delivering;
  }

  async run(signal: AbortSignal): Promise<void> {
    await this.start();
    this.log(`czujka: start, katalog botów ${this.options.botsDir}`);
    while (!signal.aborted) {
      try {
        await this.reload();
        this.startDue();
      } catch (error) {
        this.log(`czujka: błąd pętli: ${message(error)}`);
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, TICK_MS);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve(undefined);
        }, { once: true });
      });
    }
  }

  /** Wczytuje zmienione pliki czujki.toml; błędny plik wstrzymuje tylko czujki swojego bota. */
  async reload(): Promise<void> {
    const seen = new Set<string>();
    let changed = false;
    try {
      for await (const entry of Deno.readDir(this.options.botsDir)) {
        if (entry.name.startsWith(".") || entry.isFile) continue;
        const path = `${this.options.botsDir}/${entry.name}/czujki.toml`;
        let stat: Deno.FileInfo;
        try {
          stat = await Deno.stat(path);
        } catch {
          continue;
        }
        seen.add(entry.name);
        const stamp = `${stat.mtime?.getTime()}:${stat.size}`;
        if (this.files.get(entry.name)?.stamp === stamp) continue;
        changed = true;
        try {
          const watches = parseBotFile(
            entry.name,
            await Deno.readTextFile(path),
            this.options.deps,
          );
          this.files.set(entry.name, { stamp, watches });
          delete this.state.files[entry.name];
          this.log(`czujka: wczytano ${path} (czujek: ${watches.length})`);
        } catch (error) {
          const text = message(error);
          this.files.set(entry.name, { stamp, watches: [], error: text });
          this.state.files[entry.name] = text;
          this.log(
            `czujka: błąd w ${path}: ${text}; czujki tego bota wstrzymane`,
          );
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    for (const bot of [...this.files.keys()]) {
      if (seen.has(bot)) continue;
      this.files.delete(bot);
      delete this.state.files[bot];
      changed = true;
      this.log(`czujka: usunięto czujki bota ${bot}`);
    }
    changed = this.prune() || changed;
    if (this.now() - this.lastBeat >= 60_000) {
      this.lastBeat = this.now();
      this.state.heartbeat = new Date(this.lastBeat).toISOString();
      changed = true;
    }
    if (changed) await this.options.store.save(this.state);
  }

  /** Usuwa stan czujek, których już nie ma; czujki bota z błędnym plikiem zostają. */
  private prune(): boolean {
    const active = new Set(this.watches().map((w) => w.id));
    let changed = false;
    for (const id of Object.keys(this.state.watches)) {
      const bot = id.slice(0, id.lastIndexOf("/"));
      if (
        active.has(id) || this.files.get(bot)?.error || this.running.has(id)
      ) continue;
      delete this.state.watches[id];
      changed = true;
    }
    return changed;
  }

  startDue(): void {
    const now = this.now();
    for (const watch of this.watches()) {
      if (this.running.has(watch.id)) continue;
      const ws = this.state.watches[watch.id];
      if (ws?.fingerprint === watch.source.fingerprint && ws.next > now) {
        continue;
      }
      const task = this.runWatch(watch).finally(() =>
        this.running.delete(watch.id)
      );
      this.running.set(watch.id, task);
    }
    this.kick();
  }

  /** Doręcza należne wybudzenia, jeśli doręczanie już nie trwa. */
  private kick(): void {
    const now = this.now();
    if (!this.delivering && this.state.deliveries.some((d) => d.next <= now)) {
      this.delivering = this.deliver().finally(
        () => (this.delivering = undefined),
      );
    }
  }

  private async runWatch(watch: Watch): Promise<void> {
    const old = this.state.watches[watch.id];
    const ws: WatchState = old?.fingerprint === watch.source.fingerprint
      ? old
      : {
        fingerprint: watch.source.fingerprint,
        cursor: undefined,
        next: 0,
        failures: 0,
      };
    try {
      const result = await watch.source.poll(ws.cursor, ITEM_LIMIT);
      const matches: Match[] = [];
      for (const item of result.items) {
        const chain = await runChain(watch.filters, item);
        const labels = chain.verdicts.map((v) => v.label).join("; ") ||
          "bez filtrów";
        this.log(
          `${watch.id} ${item.ref}: ${
            chain.pass ? "PASUJE" : "pominięty"
          } | ${labels}`,
        );
        if (chain.pass) matches.push({ item, verdicts: chain.verdicts });
      }
      for (const note of result.notes) this.log(`${watch.id}: ${note}`);
      const at = new Date(this.now()).toISOString();
      const next: WatchState = {
        fingerprint: watch.source.fingerprint,
        cursor: result.cursor,
        lastRun: at,
        lastWake: ws.lastWake,
        next: this.now() + (result.more ? TICK_MS : watch.intervalMs),
        failures: 0,
      };
      if (matches.length || result.notes.length) {
        const id = this.newId();
        this.state.deliveries.push({
          id,
          watch: watch.id,
          thread: watch.thread,
          text: formatMessage({
            watchId: watch.id,
            deliveryId: id,
            instruction: watch.instruction,
            matches,
            notes: result.notes,
          }),
          created: this.now(),
          attempts: 0,
          next: this.now(),
        });
        next.lastWake = at;
        this.log(
          `${watch.id}: wybudzenie ${id} w kolejce (elementów: ${matches.length})`,
        );
      }
      // Kursor i wysyłka w jednym zapisie: restart nie zgubi ani nie zdubluje wybudzenia.
      this.state.watches[watch.id] = next;
    } catch (error) {
      const failures = ws.failures + 1;
      const text = message(error);
      this.state.watches[watch.id] = {
        ...ws,
        failures,
        error: text,
        next: this.now() + backoff(failures),
      };
      this.log(`${watch.id}: błąd źródła (${failures}. z rzędu): ${text}`);
    }
    await this.options.store.save(this.state);
    this.kick();
  }

  private async deliver(): Promise<void> {
    for (const delivery of [...this.state.deliveries]) {
      const now = this.now();
      if (delivery.next > now) continue;
      const remove =
        () => (this.state.deliveries = this.state.deliveries.filter((d) =>
          d.id !== delivery.id
        ));
      if (now - delivery.created > DELIVERY_TTL_MS) {
        remove();
        const ws = this.state.watches[delivery.watch];
        if (ws) {
          ws.error = `Porzucono wybudzenie ${delivery.id} po 24 h: ${
            delivery.error ?? ""
          }`;
        }
        this.log(
          `${delivery.watch}: porzucono wybudzenie ${delivery.id} po 24 h`,
        );
      } else {
        try {
          await this.options.wake(delivery.thread, delivery.text);
          remove();
          this.log(`${delivery.watch}: doręczono wybudzenie ${delivery.id}`);
        } catch (error) {
          delivery.attempts++;
          delivery.error = message(error);
          delivery.next = this.now() + backoff(delivery.attempts, 30_000);
          this.log(
            `${delivery.watch}: nie doręczono ${delivery.id} (${delivery.attempts}. próba): ${delivery.error}`,
          );
        }
      }
      await this.options.store.save(this.state);
    }
  }
}
