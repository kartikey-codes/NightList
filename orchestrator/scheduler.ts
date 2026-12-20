// Starts the night run at NIGHT_START and works out when to stop taking new tasks (NIGHT_STOP_NEW_WORK).
// Times are the machine's local time. A night is named for the date it started on.
import { runPy } from "./py.ts";
import type { PyOptions } from "./py.ts";
import type { TimeOfDay } from "./config.ts";

const minutesOf = (time: TimeOfDay) => time.hours * 60 + time.minutes;

export function dateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The night `now` falls in, or null in the daytime. 22:00 and 03:00 are both in the night of the 22:00 date. */
export function currentNightKey(now: Date, start: TimeOfDay, stop: TimeOfDay): string | null {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const from = minutesOf(start);
  const to = minutesOf(stop);
  if (from > to) {
    if (minutes >= from) return dateKey(now);
    if (minutes < to) return dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
    return null;
  }
  return minutes >= from && minutes < to ? dateKey(now) : null;
}

/** The next time the clock reads `stop`, after `now`. */
export function nextStop(now: Date, stop: TimeOfDay): Date {
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), stop.hours, stop.minutes, 0, 0);
  return at.getTime() > now.getTime() ? at : new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, stop.hours, stop.minutes, 0, 0);
}

/** Remembers which night already ran, so a restart of the bot does not start it twice. */
export interface NightMemory {
  get(): Promise<string | null>;
  set(key: string): Promise<void>;
}

export class PyNightMemory implements NightMemory {
  private readonly file: string;
  private readonly options: PyOptions;
  constructor(file: string, options: PyOptions = {}) {
    this.file = file;
    this.options = options;
  }

  async get(): Promise<string | null> {
    try {
      const out = await runPy<{ value: string }>("state", ["get", this.file, "--key", "last_night"], this.options);
      return out.value;
    } catch {
      return null; // no key yet
    }
  }

  async set(key: string): Promise<void> {
    await runPy("state", ["set", this.file, "last_night", JSON.stringify(key)], this.options);
  }
}

export interface SchedulerDeps {
  now: () => Date;
  start: TimeOfDay;
  stop: TimeOfDay;
  memory: NightMemory;
  /** Tasks waiting to run. */
  pending: () => Promise<number>;
  isRunning: () => boolean;
  /** Start the night run; it must not take new tasks after `deadline`. */
  launch: (deadline: Date, nightKey: string) => void;
}

export type TickResult = "daytime" | "already-ran" | "busy" | "nothing-queued" | "started";

/** One look at the clock. Starts the night once per night, and only when there is work. */
export async function schedulerTick(deps: SchedulerDeps): Promise<TickResult> {
  const now = deps.now();
  const key = currentNightKey(now, deps.start, deps.stop);
  if (key === null) return "daytime";
  if ((await deps.memory.get()) === key) return "already-ran";
  if (deps.isRunning()) return "busy";
  if ((await deps.pending()) === 0) return "nothing-queued";
  await deps.memory.set(key);
  deps.launch(nextStop(now, deps.stop), key);
  return "started";
}

export function startScheduler(deps: SchedulerDeps, onError: (error: unknown) => void, intervalMs = 30_000): { stop(): void } {
  const tick = () => schedulerTick(deps).catch(onError);
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  return { stop: () => clearInterval(timer) };
}
