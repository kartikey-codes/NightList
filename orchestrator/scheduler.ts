// Starts the night run at NIGHT_START and works out when to stop taking new tasks (NIGHT_STOP_NEW_WORK).
// Times are the machine's local time. A night is named for the date it started on.
import { runPy } from "./py.ts";
import type { PyOptions } from "./py.ts";
import type { SecurityLaneRepo, TimeOfDay } from "./config.ts";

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
  private readonly stateKey: string;
  constructor(file: string, options: PyOptions = {}, stateKey = "last_night") {
    this.file = file;
    this.options = options;
    this.stateKey = stateKey;
  }

  async get(): Promise<string | null> {
    try {
      const out = await runPy<{ value: string }>("state", ["get", this.file, "--key", this.stateKey], this.options);
      return out.value;
    } catch {
      return null; // no key yet
    }
  }

  async set(key: string): Promise<void> {
    await runPy("state", ["set", this.file, this.stateKey, JSON.stringify(key)], this.options);
  }
}

/** A small JSON key/value store, for state with more than one field (the security lane's rotation and count). */
export interface KeyValueState {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
}

export class PyKeyValueState implements KeyValueState {
  private readonly file: string;
  private readonly options: PyOptions;
  constructor(file: string, options: PyOptions = {}) {
    this.file = file;
    this.options = options;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    try {
      const out = await runPy<{ value: T }>("state", ["get", this.file, "--key", key], this.options);
      return out.value ?? null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    await runPy("state", ["set", this.file, key, JSON.stringify(value)], this.options);
  }
}

/**
 * The next security-lane repo to queue a task for: repos with `security_lane: true` first, then any
 * other repo with a `sonar_project_key`, rotating through that combined list. Null once `usedTonight`
 * has reached `max`, or there is no repo to pick at all.
 */
export function pickSecurityLaneRepo(
  repos: readonly SecurityLaneRepo[],
  rotation: number,
  usedTonight: number,
  max: number,
): { name: string; nextRotation: number } | null {
  if (usedTonight >= max) return null;
  const pool = [...repos.filter((repo) => repo.securityLane), ...repos.filter((repo) => !repo.securityLane && repo.sonarProjectKey)];
  if (!pool.length) return null;
  const index = ((rotation % pool.length) + pool.length) % pool.length;
  return { name: pool[index].name, nextRotation: rotation + 1 };
}

/** Sent once per calendar day, at `at`; `memory` dedups the same way the night scheduler does. */
export interface MorningReportDeps {
  now: () => Date;
  at: TimeOfDay;
  memory: NightMemory;
  nightMemory?: NightMemory;
  send: () => Promise<void>;
}

export type ReportTickResult = "waiting" | "already-sent" | "sent";

export async function morningReportTick(deps: MorningReportDeps): Promise<ReportTickResult> {
  const now = deps.now();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const startMinutes = minutesOf(deps.at);
  const endMinutes = startMinutes + 3 * 60;
  const inWindow = endMinutes <= 1440
    ? (nowMinutes >= startMinutes && nowMinutes < endMinutes)
    : (nowMinutes >= startMinutes || nowMinutes < (endMinutes % 1440));

  if (!inWindow) return "waiting";

  const lastReport = await deps.memory.get();
  const lastNight = deps.nightMemory ? await deps.nightMemory.get() : null;

  if (!lastNight || (lastReport !== null && lastNight <= lastReport)) {
    return "already-sent";
  }

  await deps.memory.set(lastNight);
  await deps.send();
  return "sent";
}

export interface SchedulerDeps {
  now: () => Date;
  start: TimeOfDay;
  stop: TimeOfDay;
  memory: NightMemory;
  isRunning: () => boolean;
  /** Start the night run; it must not take new tasks after `deadline`. */
  launch: (deadline: Date, nightKey: string) => void;
}

export type TickResult = "daytime" | "already-ran" | "busy" | "started";

/**
 * One look at the clock. Starts the night once per night, at NIGHT_START, even with an empty
 * queue: the security lane gives it work to do. A restart inside the window still starts (or, with
 * work already in flight, resumes) it, since `memory` only remembers a night once it has launched.
 */
export async function schedulerTick(deps: SchedulerDeps): Promise<TickResult> {
  const now = deps.now();
  const key = currentNightKey(now, deps.start, deps.stop);
  if (key === null) return "daytime";
  if ((await deps.memory.get()) === key) return "already-ran";
  if (deps.isRunning()) return "busy";
  await deps.memory.set(key);
  deps.launch(nextStop(now, deps.stop), key);
  return "started";
}

/** Polls `tick` right away and then on `intervalMs`, reporting any error to `onError`. */
export function startPolling(tick: () => Promise<unknown>, onError: (error: unknown) => void, intervalMs: number): { stop(): void } {
  const run = () => tick().catch(onError);
  void run();
  const timer = setInterval(() => void run(), intervalMs);
  return { stop: () => clearInterval(timer) };
}

export function startScheduler(deps: SchedulerDeps, onError: (error: unknown) => void, intervalMs = 30_000): { stop(): void } {
  return startPolling(() => schedulerTick(deps), onError, intervalMs);
}

export function startMorningReportScheduler(deps: MorningReportDeps, onError: (error: unknown) => void, intervalMs = 30_000): { stop(): void } {
  return startPolling(() => morningReportTick(deps), onError, intervalMs);
}
