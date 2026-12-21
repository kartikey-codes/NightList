// Entry point.   node orchestrator/main.ts bot | night | resume
//
//   bot     the Telegram gateway, always on; starts the night run at NIGHT_START, stops taking new
//           tasks at NIGHT_STOP_NEW_WORK and then sends the report
//   night   run the workflow now, once
//   resume  continue from the saved checkpoints (logs "picked up again at task X of Y, step Z")
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PyGitOps, PyRunLog, PySonarOps, PyTaskStore, parseList } from "./adapters.ts";
import { makeSecurityTask, securityTaskId } from "./agents.ts";
import { buildNightRecord, lastNightStart, morningReport } from "./report.ts";
import type { CrewDeps } from "./agents.ts";
import { ConfigError, loadAllowedRepos, loadConfig, loadSecurityLaneRepos, loadSonarProjectKeys } from "./config.ts";
import type { Config } from "./config.ts";
import { newNightState, runNight } from "./night.ts";
import {
  PyKeyValueState,
  PyNightMemory,
  currentNightKey,
  dateKey,
  nextStop,
  pickSecurityLaneRepo,
  startMorningReportScheduler,
  startScheduler,
} from "./scheduler.ts";
import type { KeyValueState } from "./scheduler.ts";
import { createBot, createHandler, createNotifier } from "./telegram.ts";
import type { NightControl } from "./telegram.ts";
import { IN_FLIGHT } from "./types.ts";
import type { LogEvent, NewTask, Task } from "./types.ts";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Resolves when the bot should stop (SIGINT/SIGTERM by default). */
  waitForStop?: Promise<void>;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Scheduler poll interval; tests make it short. */
  tickMs?: number;
  /** Telegram long-poll timeout in seconds; tests make it short. */
  pollSec?: number;
}

const COMMANDS = ["bot", "night", "resume"];

const USAGE = `usage: node orchestrator/main.ts <command>
  bot      Telegram gateway, always on; runs the night at NIGHT_START
  night    run the night workflow now, once
  resume   continue from the saved checkpoints`;

export function buildCrew(config: Config, env: NodeJS.ProcessEnv, io: Io): CrewDeps {
  const py = {
    cwd: config.root,
    env: { DATA_DIR: config.dataDir, RUNS_DIR: config.runsDir },
    runsDir: config.runsDir,
    reposFile: config.reposFile,
  };
  const log = new PyRunLog(py);
  const canNotify = Boolean(config.botToken && config.allowedUserId);
  const send = canNotify ? createNotifier(config.botToken, config.allowedUserId, io.fetch) : undefined;
  return {
    store: new PyTaskStore(py),
    log,
    git: new PyGitOps(py),
    builder: { runsDir: config.runsDir, root: config.root, timeoutSeconds: config.timeoutSeconds, sourceEnv: env },
    allowedRepos: () => loadAllowedRepos(config.reposFile),
    dataDir: config.dataDir,
    sonar: new PySonarOps(py),
    sonarProjectKeys: loadSonarProjectKeys(config.reposFile),
    parse: (text) => parseList(text, py),
    notify: async (text) => {
      if (send) await send(text);
      else await log.log("reporter", `(Telegram is not configured) ${text.split("\n")[0]}`);
    },
  };
}

/** How many backlog findings to look at per repo on one pull (default 2, env SECURITY_LANE_PER_REPO). */
function securityLanePerRepo(env: NodeJS.ProcessEnv): number {
  return parseInt(env.SECURITY_LANE_PER_REPO ?? "", 10) || 2;
}

/**
 * Build the `pullSecurityWork` hook: one SonarQube finding at a time, from the next repo
 * `pickSecurityLaneRepo` rotates to, skipping findings already queued tonight or on an earlier
 * night (deduped by `securityTaskId`, a hash of repo+rule+file+line). Null once every security-lane
 * repo has nothing left, or the night's SECURITY_LANE_MAX_TASKS cap is reached.
 */
export function makeSecurityLanePuller(
  config: Config,
  crew: CrewDeps,
  state: KeyValueState,
  now: () => Date,
): () => Promise<NewTask | null> {
  const repos = loadSecurityLaneRepos(config.reposFile);
  const perRepoLimit = securityLanePerRepo(process.env);

  return async (): Promise<NewTask | null> => {
    const today = dateKey(now());
    let rotation = (await state.get<number>("rotation")) ?? 0;
    const usedTonight = (await state.get<number>(`count.${today}`)) ?? 0;
    const known = new Set((await crew.store.list()).map((t: Task) => t.id));

    for (let attempt = 0; attempt < repos.length; attempt++) {
      const picked = pickSecurityLaneRepo(repos, rotation, usedTonight, config.securityLaneMaxTasks);
      if (!picked) return null;
      rotation = picked.nextRotation;
      const repo = repos.find((r) => r.name === picked.name);
      if (!repo || !repo.sonarProjectKey) continue;
      let findings;
      try {
        findings = await crew.sonar.backlog(repo.sonarProjectKey, perRepoLimit);
      } catch (error) {
        await crew.log.log("planner", `security lane: could not read backlog for ${repo.name}: ${(error as Error).message}`);
        continue;
      }
      const finding = findings.find((f) => !known.has(securityTaskId(repo.name, f)));
      if (!finding) continue;
      await state.set("rotation", rotation);
      await state.set(`count.${today}`, usedTonight + 1);
      return makeSecurityTask(repo.name, finding);
    }
    return null;
  };
}

function stopSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

async function runBot(config: Config, crew: CrewDeps, io: Io): Promise<number> {
  const now = io.now ?? (() => new Date());
  const state = newNightState();
  const fail = (what: string) => (error: unknown) => crew.log.log("supervisor", `${what}: ${(error as Error).message}`);

  const readEvents = async (): Promise<LogEvent[]> => {
    try {
      return crew.log instanceof PyRunLog ? await crew.log.readEvents() : [];
    } catch {
      return [];
    }
  };
  const securityState = new PyKeyValueState(join(config.dataDir, "state", "security.json"), { cwd: config.root, env: { DATA_DIR: config.dataDir } });
  const pullSecurityWork = makeSecurityLanePuller(config, crew, securityState, now);

  const launch = (only?: string, deadline?: Date, resume = false): boolean => {
    if (state.running) return false;
    const shouldStop = deadline ? () => now().getTime() >= deadline.getTime() : undefined;
    const pad = (n: number) => String(n).padStart(2, "0");
    void runNight(crew, {
      only,
      state,
      resume,
      shouldStop,
      now,
      minNightHours: config.minNightHours,
      pullSecurityWork,
      idleWaitMs: io.tickMs,
      morningReportAt: `${pad(config.morningReportAt.hours)}:${pad(config.morningReportAt.minutes)}`,
    }).catch(async (error: unknown) => {
      await fail("night run stopped by an error")(error);
      await crew.notify(`\u26a0\ufe0f The night run stopped: ${(error as Error).message}\nIt will pick up from its last checkpoint on /run or when the bot restarts.`).catch(() => undefined);
    });
    return true;
  };
  const pad = (n: number) => String(n).padStart(2, "0");
  const night: NightControl = {
    state,
    startsAt: `${pad(config.nightStart.hours)}:${pad(config.nightStart.minutes)}`,
    start: (only) => launch(only),
  };

  const bot = createBot({
    token: config.botToken,
    allowedUserId: config.allowedUserId,
    handler: createHandler({ crew, night, now, readEvents, since: () => lastNightStart(now(), config.nightStart) }),
    log: crew.log,
    fetch: io.fetch,
    timeoutSec: io.pollSec,
  });
  if (!(await bot.start())) {
    io.err("Telegram rejected the bot token (getMe failed). Check TELEGRAM_BOT_TOKEN.");
    return 1;
  }
  await crew.log.log("supervisor", `bot is up; the night run starts at ${night.startsAt}`);
  io.out(`NightList bot is up. Night run starts at ${night.startsAt}. Ctrl-C to stop.`);

  // A restart in the middle of a night picks the unfinished task straight back up.
  const unfinished = (await crew.store.list()).filter((task) => IN_FLIGHT.includes(task.status));
  if (unfinished.length) {
    const inNight = currentNightKey(now(), config.nightStart, config.nightStop) !== null;
    launch(undefined, inNight ? nextStop(now(), config.nightStop) : undefined, true);
  }

  const morningReportScheduler = startMorningReportScheduler(
    {
      now,
      at: config.morningReportAt,
      memory: new PyNightMemory(join(config.dataDir, "state", "report.json"), { cwd: config.root, env: { DATA_DIR: config.dataDir } }, "last_report"),
      nightMemory: new PyNightMemory(join(config.dataDir, "state", "scheduler.json"), { cwd: config.root, env: { DATA_DIR: config.dataDir } }),
      send: async () => {
        const record = buildNightRecord(await crew.store.list(), await readEvents(), { since: lastNightStart(now(), config.nightStart) });
        const text = await morningReport(record, { llmProvider: crew.llmProvider, log: crew.log });
        await crew.log.log("reporter", `morning report: ${text.split("\n")[0]}`);
        await crew.notify(`${text}\n\n/approve marks the passed PRs ready, /review lists them, /ask <question> asks about the night.`).catch(() => undefined);
      },
    },
    (error) => void fail("morning report scheduler")(error),
    io.tickMs,
  );

  const scheduler = startScheduler(
    {
      now,
      start: config.nightStart,
      stop: config.nightStop,
      memory: new PyNightMemory(join(config.dataDir, "state", "scheduler.json"), { cwd: config.root, env: { DATA_DIR: config.dataDir } }),
      pending: async () => (await crew.store.list()).filter((task) => task.status !== "done" && task.status !== "failed").length,
      isRunning: () => state.running,
      launch: (deadline) => void launch(undefined, deadline),
    },
    (error) => void fail("scheduler")(error),
    io.tickMs,
  );

  await (io.waitForStop ?? stopSignal());
  scheduler.stop();
  morningReportScheduler.stop();
  bot.stop();
  await crew.log.log("supervisor", "bot stopped");
  return 0;
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, io?: Partial<Io>): Promise<number> {
  const out = io?.out ?? ((line: string) => console.log(line));
  const err = io?.err ?? ((line: string) => console.error(line));
  const full: Io = { out, err, ...io };
  const command = argv[0] ?? "";
  if (!COMMANDS.includes(command)) {
    err(USAGE);
    return 2;
  }
  let config: Config;
  try {
    config = loadConfig(env, command === "bot");
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    err(`${error.message}\nCopy .env.example to .env and fill it in.`);
    return 2;
  }
  const crew = buildCrew(config, env, full);
  if (command === "bot") return runBot(config, crew, full);

  const result = await runNight(crew, { resume: command === "resume", now: full.now, minNightHours: 0, morningReportAt: "the usual time" });
  out(result.report);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (existsSync(".env")) process.loadEnvFile(".env");
  process.exit(await main(process.argv.slice(2)));
}
