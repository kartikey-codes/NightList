// Settings for the orchestrator, read from the environment (.env is loaded into it by main.ts).
// The Python side has its own typed loader (nightlist/config.py); these are the keys the TS layer needs.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The NightList repo root (the folder with `nightlist/` and `orchestrator/`), wherever the process was started. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface TimeOfDay {
  hours: number;
  minutes: number;
}

export interface Config {
  /** Absolute path of the NightList repo; every relative path below is resolved against it. */
  root: string;
  botToken: string;
  allowedUserId: string;
  nightStart: TimeOfDay;
  nightStop: TimeOfDay;
  timeoutSeconds: number;
  runsDir: string;
  dataDir: string;
  reposFile: string;
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

export function parseTime(name: string, value: string): TimeOfDay {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  const hours = match ? Number(match[1]) : NaN;
  const minutes = match ? Number(match[2]) : NaN;
  if (!match || hours > 23 || minutes > 59) throw new ConfigError([`${name} must look like HH:MM, got ${JSON.stringify(value)}`]);
  return { hours, minutes };
}

/**
 * `needTelegram`: the bot cannot run without its token and the allowed user id.
 * RUNS_DIR, DATA_DIR and REPOS_FILE come back absolute: relative values are taken from `root`
 * (the NightList repo), never from the process cwd. Tirion runs with `--cd <worktree>`, so any
 * relative path handed to it would be resolved inside the worktree.
 */
export function loadConfig(env: NodeJS.ProcessEnv, needTelegram: boolean, root: string = repoRoot): Config {
  const problems: string[] = [];
  const get = (key: string, fallback = "") => (env[key] ?? "").trim() || fallback;
  if (needTelegram) {
    for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_ID"]) {
      if (!get(key)) problems.push(`missing required value ${key}`);
    }
  }
  const allowedUserId = get("TELEGRAM_ALLOWED_USER_ID");
  if (allowedUserId && !/^\d+$/.test(allowedUserId)) problems.push("TELEGRAM_ALLOWED_USER_ID must be a number");

  const time = (key: string, fallback: string): TimeOfDay => {
    try {
      return parseTime(key, get(key, fallback));
    } catch (error) {
      problems.push(...(error as ConfigError).problems);
      return parseTime(key, fallback);
    }
  };
  const nightStart = time("NIGHT_START", "22:00");
  const nightStop = time("NIGHT_STOP_NEW_WORK", "06:00");
  const timeoutSeconds = Number(get("TIRION_TASK_TIMEOUT_SECONDS", "1200"));
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) problems.push("TIRION_TASK_TIMEOUT_SECONDS must be a positive whole number");
  if (problems.length) throw new ConfigError(problems);
  const path = (key: string, fallback: string) => resolve(root, get(key, fallback));
  return {
    root,
    botToken: get("TELEGRAM_BOT_TOKEN"),
    allowedUserId,
    nightStart,
    nightStop,
    timeoutSeconds,
    runsDir: path("RUNS_DIR", "runs"),
    dataDir: path("DATA_DIR", "data"),
    reposFile: path("REPOS_FILE", "repos.yaml"),
  };
}
