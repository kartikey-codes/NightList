// Settings for the orchestrator, read from the environment (.env is loaded into it by main.ts).
// The Python side has its own typed loader (nightlist/config.py); these are the keys the TS layer needs.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  /** The night keeps pulling security-lane work until at least this many hours have passed. */
  minNightHours: number;
  /** At most this many security-lane tasks get queued in one night. */
  securityLaneMaxTasks: number;
  /** When the morning report goes out, once per night. */
  morningReportAt: TimeOfDay;
  timeoutSeconds: number;
  runsDir: string;
  dataDir: string;
  reposFile: string;
}

export interface SecurityLaneRepo {
  name: string;
  sonarProjectKey: string;
  securityLane: boolean;
}

/** Every `name:` value of a `- name: ...` entry inside the given top-level section (e.g. `repos:` or `forks:`). */
function parseSectionNames(text: string, section: string): string[] {
  const names: string[] = [];
  let inSection = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    if (!/^\s/.test(line) && stripped === `${section}:`) {
      inSection = true;
      continue;
    }
    if (!/^\s/.test(line) && stripped.endsWith(":")) {
      inSection = false;
      continue;
    }
    if (!inSection) continue;
    let item = stripped.startsWith("- ") ? stripped.slice(2).trim() : stripped;
    const named = /^name:\s*(.+)$/.exec(item);
    if (!named) continue;
    item = named[1].replace(/\s*#.*$/, "").trim();
    if (item.length >= 2 && item[0] === item[item.length - 1] && (item[0] === '"' || item[0] === "'")) {
      item = item.slice(1, -1);
    }
    if (item) names.push(item);
  }
  return names;
}

/** Repo names allowed for the night crew: `repos:` in repos.yaml plus `forks:` in forks.yaml next to it, if it exists. */
export function loadAllowedRepos(reposFile: string): string[] {
  const names = new Set<string>();
  if (existsSync(reposFile)) {
    for (const name of parseSectionNames(readFileSync(reposFile, "utf8"), "repos")) names.add(name);
  }
  const forksFile = join(dirname(reposFile), "forks.yaml");
  if (existsSync(forksFile)) {
    for (const name of parseSectionNames(readFileSync(forksFile, "utf8"), "forks")) names.add(name);
  }
  return [...names];
}

/** Every full `- name: ...` entry inside the given top-level section, as a plain key/value record. */
function parseSectionEntries(text: string, section: string): Record<string, string>[] {
  const entries: Record<string, string>[] = [];
  let inSection = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    if (!/^\s/.test(line) && stripped === `${section}:`) {
      inSection = true;
      continue;
    }
    if (!/^\s/.test(line) && stripped.endsWith(":")) {
      inSection = false;
      continue;
    }
    if (!inSection) continue;
    let item = stripped;
    if (stripped.startsWith("- ")) {
      entries.push({});
      item = stripped.slice(2).trim();
    }
    if (!entries.length) continue;
    const match = /^([a-zA-Z0-9_]+):\s*(.*)$/.exec(item);
    if (!match) continue;
    let value = match[2].replace(/\s*#.*$/, "").trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    }
    entries[entries.length - 1][match[1]] = value;
  }
  return entries;
}

/** Repos for the security lane: `security_lane: true` entries first, then any with a `sonar_project_key`. */
export function loadSecurityLaneRepos(reposFile: string): SecurityLaneRepo[] {
  if (!existsSync(reposFile)) return [];
  return parseSectionEntries(readFileSync(reposFile, "utf8"), "repos")
    .filter((entry) => entry.name)
    .map((entry) => ({
      name: entry.name,
      sonarProjectKey: entry.sonar_project_key ?? "",
      securityLane: (entry.security_lane ?? "").toLowerCase() === "true",
    }));
}

/** Repo names forks.yaml's `forks:` lists (next to `reposFile`, if it exists): used by the
 * workflow-file guardrail to tell a fork from an ordinary (possibly upstream) repo. */
export function loadForkRepoNames(reposFile: string): string[] {
  const forksFile = join(dirname(reposFile), "forks.yaml");
  if (!existsSync(forksFile)) return [];
  return parseSectionNames(readFileSync(forksFile, "utf8"), "forks");
}

/** `{repo name: sonar_project_key}` for every entry with one, in the given file's top-level `section:`. */
function sonarProjectKeysFrom(file: string, section: string): Record<string, string> {
  const keys: Record<string, string> = {};
  if (!existsSync(file)) return keys;
  let inSection = false;
  let currentName: string | null = null;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    if (!/^\s/.test(line) && stripped === `${section}:`) {
      inSection = true;
      continue;
    }
    if (!/^\s/.test(line) && stripped.endsWith(":")) {
      inSection = false;
      continue;
    }
    if (!inSection) continue;
    const item = stripped.startsWith("- ") ? stripped.slice(2).trim() : stripped;
    const unquote = (value: string) => {
      const v = value.replace(/\s*#.*$/, "").trim();
      return v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === '"' || v[0] === "'") ? v.slice(1, -1) : v;
    };
    const named = /^name:\s*(.+)$/.exec(item);
    if (named) {
      currentName = unquote(named[1]);
      continue;
    }
    const keyed = /^sonar_project_key:\s*(.*)$/.exec(item);
    if (keyed && currentName) keys[currentName] = unquote(keyed[1]);
  }
  return keys;
}

/** `{repo name: sonar_project_key}` for every `repos:` entry in repos.yaml, plus every fork in
 * forks.yaml next to it, that has one. */
export function loadSonarProjectKeys(reposFile: string): Record<string, string> {
  const forksFile = join(dirname(reposFile), "forks.yaml");
  return { ...sonarProjectKeysFrom(reposFile, "repos"), ...sonarProjectKeysFrom(forksFile, "forks") };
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
  const morningReportAt = time("MORNING_REPORT_AT", "09:00");
  const timeoutSeconds = Number(get("TIRION_TASK_TIMEOUT_SECONDS", "1200"));
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) problems.push("TIRION_TASK_TIMEOUT_SECONDS must be a positive whole number");
  const minNightHours = Number(get("MIN_NIGHT_HOURS", "6"));
  if (!Number.isFinite(minNightHours) || minNightHours < 0) problems.push("MIN_NIGHT_HOURS must be a non-negative number");
  const securityLaneMaxTasks = Number(get("SECURITY_LANE_MAX_TASKS", "12"));
  if (!Number.isInteger(securityLaneMaxTasks) || securityLaneMaxTasks < 0) problems.push("SECURITY_LANE_MAX_TASKS must be a non-negative whole number");
  if (problems.length) throw new ConfigError(problems);
  const path = (key: string, fallback: string) => resolve(root, get(key, fallback));
  return {
    root,
    botToken: get("TELEGRAM_BOT_TOKEN"),
    allowedUserId,
    nightStart,
    nightStop,
    minNightHours,
    securityLaneMaxTasks,
    morningReportAt,
    timeoutSeconds,
    runsDir: path("RUNS_DIR", "runs"),
    dataDir: path("DATA_DIR", "data"),
    reposFile: path("REPOS_FILE", "repos.yaml"),
  };
}
