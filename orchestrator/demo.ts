// `npm run pull-the-plug`: a demo judges can run with no accounts and no tokens.
//
// It makes a tiny local git repo "demo-app" and three short tasks, then runs the real night
// workflow (runNight, the real task queue, the real log) against fake GitHub, SonarQube and
// Tirion. The crew runs in a CHILD process; the parent kills it with SIGKILL while task 2 is in
// Tirion, waits a second, and starts a new child that resumes from the saved checkpoints. Then
// it checks the files on disk and reports.
//
// Keep this entry point tiny: everything a test can run in-process lives in an exported function
// below; only the bottom `if (import.meta.url === ...)` guard and the --child branch run only in
// a child process, so they are not counted for coverage.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PyRunLog, PyTaskStore } from "./adapters.ts";
import type { CrewDeps } from "./agents.ts";
import { newNightState, runNight } from "./night.ts";
import type {
  CommitInfo,
  GitOps,
  NewTask,
  PrInfo,
  SonarGateResult,
  SonarIssue,
  SonarOps,
  WorktreeInfo,
} from "./types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const TONIGHT_FILE = join(here, "..", "demo", "tonight.txt");

/** Resolve `git` once to a fixed absolute path instead of relying on PATH at every call site. */
function resolveGitPath(): string {
  for (const candidate of ["/usr/bin/git", "/usr/local/bin/git"]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("git not found at /usr/bin/git or /usr/local/bin/git");
}

const GIT = resolveGitPath();

/** A fixed, minimal PATH for child processes spawned by the demo, so none of them search PATH. */
const FIXED_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Run `git` at its resolved absolute path, with a fixed PATH env, never through a shell. */
function runGit(args: string[], cwd: string): Buffer {
  return execFileSync(GIT, args, { cwd, env: { ...process.env, PATH: FIXED_PATH } });
}

export interface DemoPaths {
  root: string;
  demoApp: string;
  dataDir: string;
  runsDir: string;
  /** Persisted fake GitHub state (worktrees, commits, PRs), so a resumed child sees it too. */
  gitStateFile: string;
  tirionBin: string;
  tirionCallsLog: string;
}

interface GitState {
  worktrees: string[];
  commits: string[];
  published: Array<{ taskId: string; number: number; url: string }>;
  readyCalls: Array<{ repo: string; prNumber: string | number }>;
}

function loadGitState(paths: DemoPaths): GitState {
  if (!existsSync(paths.gitStateFile)) return { worktrees: [], commits: [], published: [], readyCalls: [] };
  return JSON.parse(readFileSync(paths.gitStateFile, "utf8"));
}

function saveGitState(paths: DemoPaths, state: GitState): void {
  const temp = `${paths.gitStateFile}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2));
  rmSync(paths.gitStateFile, { force: true });
  writeFileSync(paths.gitStateFile, readFileSync(temp, "utf8"));
  rmSync(temp, { force: true });
}

/** The 3 tasks in demo/tonight.txt, one per line. */
export function readTonightTasks(): NewTask[] {
  const lines = readFileSync(TONIGHT_FILE, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.map((title, index) => ({
    id: `demo-${index + 1}`,
    repo: "demo-app",
    title,
    details: title,
  }));
}

/** A fake `tirion` binary: takes ~2 seconds and makes one small real edit to NOTES.md. */
const FAKE_TIRION_SCRIPT = `#!/bin/bash
here="$(cd "$(dirname "$0")" && pwd)"
echo "$@" >> "$here/calls.log"
worktree=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--cd" ]; then worktree="$2"; fi
  shift
done
sleep 2
if [ -n "$worktree" ]; then
  echo "- another line from tonight's demo run" >> "$worktree/NOTES.md"
fi
echo '{"schema_version":1,"outcome":{"status":"succeeded"},"exit_code":0,"final_text":"Added a line to NOTES.md","session_id":"sess_demo"}'
exit 0
`;

/** Make the temp folder: demo-app (a tiny local git repo), data/runs dirs and the fake tirion. */
export function setupDemo(root: string): DemoPaths {
  const demoApp = join(root, "demo-app");
  mkdirSync(demoApp, { recursive: true });
  runGit(["init", "-q", "-b", "main"], demoApp);
  runGit(["config", "user.email", "demo@nightlist.local"], demoApp);
  runGit(["config", "user.name", "NightList Demo"], demoApp);
  writeFileSync(join(demoApp, "NOTES.md"), "# Tonight's notes\n");
  runGit(["add", "."], demoApp);
  runGit(["commit", "-q", "-m", "initial commit"], demoApp);

  const dataDir = join(root, "data");
  const runsDir = join(root, "runs");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });

  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const tirionBin = join(binDir, "tirion");
  writeFileSync(tirionBin, FAKE_TIRION_SCRIPT);
  chmodSync(tirionBin, 0o755);

  const paths: DemoPaths = {
    root,
    demoApp,
    dataDir,
    runsDir,
    gitStateFile: join(root, "fake-github-state.json"),
    tirionBin,
    tirionCallsLog: join(binDir, "calls.log"),
  };
  saveGitState(paths, { worktrees: [], commits: [], published: [], readyCalls: [] });
  return paths;
}

/** Fake GitHub ops over a real local git repo, persisted to disk so a resumed child sees them too. */
function makeDemoGit(paths: DemoPaths): GitOps {
  return {
    async createWorktree(repo: string, taskId: string): Promise<WorktreeInfo> {
      const worktree = join(paths.root, "worktrees", taskId);
      const branch = `nightlist/${taskId}`;
      if (!existsSync(worktree)) {
        runGit(["worktree", "add", "-q", "-b", branch, worktree, "main"], paths.demoApp);
      }
      const state = loadGitState(paths);
      state.worktrees.push(`${repo}:${taskId}`);
      saveGitState(paths, state);
      return { worktree, branch, base: "main" };
    },
    async commit(worktree: string, message: string): Promise<CommitInfo> {
      runGit(["add", "-A"], worktree);
      const status = runGit(["status", "--porcelain"], worktree).toString().trim();
      if (status) runGit(["commit", "-q", "-m", message], worktree);
      const sha = runGit(["rev-parse", "HEAD"], worktree).toString().trim();
      const ahead = Number(runGit(["rev-list", "--count", "main..HEAD"], worktree).toString().trim());
      const state = loadGitState(paths);
      state.commits.push(message);
      saveGitState(paths, state);
      return { committed: ahead > 0, sha, ahead };
    },
    async publish(repo: string, taskId: string, title: string): Promise<PrInfo> {
      const state = loadGitState(paths);
      const existing = state.published.find((p) => p.taskId === taskId);
      const branch = `nightlist/${taskId}`;
      if (existing) return { url: existing.url, number: existing.number, created: false, branch, base: "main" };
      const number = state.published.length + 1;
      const url = `https://example.invalid/${repo}/pull/${number}`;
      state.published.push({ taskId, number, url });
      saveGitState(paths, state);
      return { url, number, created: true, branch, base: "main" };
    },
    async changedFiles(worktree: string): Promise<string[]> {
      return runGit(["diff", "--name-only", "main"], worktree)
        .toString()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    },
    async diffStat(worktree: string, base: string): Promise<{ total: number }> {
      const out = runGit(["diff", "--shortstat", base], worktree).toString();
      const match = /(\d+) insertion|(\d+) deletion/.exec(out);
      return { total: match ? Number(match[1] ?? match[2] ?? 0) : 0 };
    },
    async revertFile(worktree: string, path: string): Promise<void> {
      runGit(["checkout", "--", path], worktree);
    },
    async markReady(repo: string, prNumber: string | number): Promise<void> {
      const state = loadGitState(paths);
      state.readyCalls.push({ repo, prNumber });
      saveGitState(paths, state);
    },
    // Not part of GitOps yet elsewhere in the codebase; the demo's fake implements it ahead of
    // time so it is ready once the real interface grows it. The demo never inspects line ranges.
    async addedLines(): Promise<Record<string, unknown>> {
      return {};
    },
  } as GitOps;
}

/** The demo never configures a SonarQube project, so the gate is never actually queried. */
const demoSonar: SonarOps = {
  async gate(): Promise<SonarGateResult> {
    return { status: "OK", conditions: [] };
  },
  async prIssues(): Promise<SonarIssue[]> {
    return [];
  },
  async backlog(): Promise<SonarIssue[]> {
    return [];
  },
};

export interface DemoCrew {
  deps: CrewDeps;
  notices: string[];
}

/** The real task store and run log (nightlist/queue.py, nightlist/log.py), fake everything else. */
export function makeDemoCrew(paths: DemoPaths): DemoCrew {
  const options = { env: { DATA_DIR: paths.dataDir, RUNS_DIR: paths.runsDir }, runsDir: paths.runsDir };
  const notices: string[] = [];
  const deps: CrewDeps = {
    store: new PyTaskStore(options),
    log: new PyRunLog(options),
    git: makeDemoGit(paths),
    builder: {
      runsDir: paths.runsDir,
      root: paths.root,
      timeoutSeconds: 60,
      tirionBin: paths.tirionBin,
      sourceEnv: { PATH: process.env.PATH ?? "", HOME: paths.root },
      retries: 0,
      sleep: async () => undefined,
    },
    allowedRepos: () => ["demo-app"],
    sonar: demoSonar,
    sonarProjectKeys: {},
    parse: async () => ({ tasks: [], unclear: [] }),
    notify: async (text: string) => {
      notices.push(text);
      console.log(`[telegram] ${text.split("\n")[0]}`);
    },
  };
  return { deps, notices };
}

const REPORT_FILE = "report.txt";

/** Run the night once in this process: the whole crew (planner, builder, gatekeeper, reporter).
 * Returns the report text and also saves it to disk so a child process can hand it to the parent. */
export async function runDemoNight(paths: DemoPaths, resume: boolean): Promise<string> {
  const { deps } = makeDemoCrew(paths);
  const result = await runNight(deps, { state: newNightState(), resume, minNightHours: 0 });
  writeFileSync(join(paths.root, REPORT_FILE), result.report);
  return result.report;
}

/** The report the most recent `runDemoNight` call wrote to disk, or "" if none has run yet. */
export function readDemoReport(paths: DemoPaths): string {
  const file = join(paths.root, REPORT_FILE);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export interface DemoCheck {
  name: string;
  pass: boolean;
  detail: string;
}

/** How many times the fake Tirion was launched for this exact session id (`nl-<task id>`, not a
 * `-gemini` fallback session): one line of calls.log per launch. */
function tirionCallCount(paths: DemoPaths, sessionId: string): number {
  if (!existsSync(paths.tirionCallsLog)) return 0;
  const pattern = new RegExp(`--session-id ${sessionId}(?:\\s|$)`);
  return readFileSync(paths.tirionCallsLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((line) => pattern.test(line)).length;
}

/** The checks the brief asks for, read straight off disk after the demo finishes. */
export async function checkDemoResult(paths: DemoPaths): Promise<DemoCheck[]> {
  const { deps } = makeDemoCrew(paths);
  const tasks = await deps.store.list();
  const checks: DemoCheck[] = [];

  // tirion.json is overwritten by every run, so it can never show a repeat; calls.log is
  // append-only across both child processes and tells the real story.
  const task1Calls = tirionCallCount(paths, "nl-demo-1");
  checks.push({
    name: "task 1 was not run again",
    pass: task1Calls === 1,
    detail: `tirion was launched ${task1Calls} time(s) for task 1 (session nl-demo-1)`,
  });

  const task2Calls = tirionCallCount(paths, "nl-demo-2");
  checks.push({
    name: "task 2 was killed once and resumed once",
    pass: task2Calls === 2,
    detail: `tirion was launched ${task2Calls} time(s) for task 2 (session nl-demo-2): expected 2 (killed, then resumed)`,
  });

  const gitState = loadGitState(paths);
  const perTask = new Map<string, number>();
  for (const p of gitState.published) perTask.set(p.taskId, (perTask.get(p.taskId) ?? 0) + 1);
  const allDone = tasks.length === 3 && tasks.every((t) => t.status === "done");
  const exactlyOnePrEach = tasks.every((t) => (perTask.get(t.id) ?? 0) === 1);
  const noDuplicates = [...perTask.values()].every((count) => count === 1);
  checks.push({
    name: "all 3 tasks are done, with exactly 3 PRs, one per task",
    pass: allDone && exactlyOnePrEach && noDuplicates && gitState.published.length === 3,
    detail: `${tasks.filter((t) => t.status === "done").length}/${tasks.length} task(s) done, ${gitState.published.length} PR(s) published`,
  });

  const logText = existsSync(paths.runsDir)
    ? readdirSync(paths.runsDir)
        .filter((name) => name.endsWith(".log"))
        .map((name) => readFileSync(join(paths.runsDir, name), "utf8"))
        .join("")
    : "";
  checks.push({
    name: 'the log has "picked up again at task"',
    pass: logText.includes("picked up again at task"),
    detail: logText.includes("picked up again at task") ? "found" : "not found in the run log",
  });

  return checks;
}

function latestLogPath(paths: DemoPaths): string | null {
  if (!existsSync(paths.runsDir)) return null;
  const logs = readdirSync(paths.runsDir).filter((name) => name.endsWith(".log")).sort();
  return logs.length ? join(paths.runsDir, logs[logs.length - 1]) : null;
}

/** The few events.jsonl entries the demo needs to show: task start, resume-from-checkpoints,
 * "picked up again" and task-done. Never prints text read from the file: only a fixed label per
 * event plus the task id, taken from `taskIds` (the demo's own list), never the file's own string. */
export function demoLogHighlights(paths: DemoPaths, taskIds: string[]): string[] {
  const eventsPath = join(paths.runsDir, "events.jsonl");
  if (!existsSync(eventsPath)) return [];
  const lines = readFileSync(eventsPath, "utf8").split("\n").filter(Boolean);
  const highlights: string[] = [];
  for (const line of lines) {
    let event: { agent?: string; task?: string | null; message?: string };
    try {
      event = JSON.parse(line);
    } catch {
      continue; // ignore malformed lines; events.jsonl is append-only so this should not happen
    }
    const message = event.message ?? "";
    const taskId = taskIds.find((id) => id === event.task) ?? null;
    const withTask = (label: string) => (taskId ? `${label}: ${taskId}` : label);
    if (event.agent === "builder" && message.startsWith("running tirion")) {
      highlights.push(withTask("task started"));
    } else if (message === "resuming from checkpoints") {
      highlights.push("resuming from checkpoints");
    } else if (/^picked up again at task/.test(message)) {
      highlights.push(withTask("picked up again"));
    } else if (event.agent === "supervisor" && message.startsWith("done: ")) {
      highlights.push(withTask("task done"));
    }
  }
  return highlights;
}

/** Poll events.jsonl until a "running tirion" event for `taskId` appears AND the fake Tirion's
 * calls.log has an entry for that task's session id, or `timeoutMs` passes. Both must hold: the
 * log line is written just before the process starts, so it alone can still race the kill. */
export async function waitForTirionStart(paths: DemoPaths, taskId: string, timeoutMs: number): Promise<boolean> {
  const eventsPath = join(paths.runsDir, "events.jsonl");
  const sessionId = `nl-${taskId}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let sawRunningTirion = false;
    if (existsSync(eventsPath)) {
      const lines = readFileSync(eventsPath, "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as { agent?: string; task?: string; message?: string };
          if (event.agent === "builder" && event.task === taskId && (event.message ?? "").startsWith("running tirion")) {
            sawRunningTirion = true;
            break;
          }
        } catch {
          // ignore malformed lines; events.jsonl is append-only so this should not happen
        }
      }
    }
    if (sawRunningTirion && tirionCallCount(paths, sessionId) > 0) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  return false;
}

function spawnChild(root: string, resume: boolean): ReturnType<typeof spawn> {
  const args = [fileURLToPath(import.meta.url), "--child", root, resume ? "resume" : "night"];
  return spawn(process.execPath, args, { stdio: "inherit" });
}

function childExit(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolveExit) => {
    child.once("exit", () => resolveExit());
    child.once("error", () => resolveExit());
  });
}

export interface DemoOptions {
  /** Keep the temp folder instead of deleting it. */
  keep?: boolean;
}

/** Run the whole demo: set up, run the crew in a child, pull the plug, resume, check, report. Exit code. */
export async function runDemo(options: DemoOptions = {}): Promise<number> {
  console.log("NightList \u2014 pull the plug");
  console.log("GitHub, SonarQube and Tirion below are all fakes; the kill and the resume are real.");
  console.log("");

  const root = mkdtempSync(join(tmpdir(), "nightlist-demo-"));
  const paths = setupDemo(root);
  const tasks = readTonightTasks();
  const store = new PyTaskStore({ env: { DATA_DIR: paths.dataDir }, runsDir: paths.runsDir });
  await store.add(tasks);
  console.log(`Queued ${tasks.length} task(s) for demo-app.`);

  const secondTaskId = tasks[1]?.id ?? "demo-2";
  console.log("Starting the night run in a child process\u2026");
  const first = spawnChild(root, false);
  const reachedTask2 = await waitForTirionStart(paths, secondTaskId, 60_000);
  if (!reachedTask2) {
    // Never kill at a random moment: without task 2 in Tirion, a kill would not demonstrate a
    // resume at all, so stop the child cleanly and report the problem instead.
    console.log("task 2 never reached Tirion in time; not pulling the plug.");
    first.kill("SIGTERM");
    await childExit(first);
    if (!options.keep) rmSync(root, { recursive: true, force: true });
    else console.log(`Kept the temp folder: ${root}`);
    return 1;
  }
  first.kill("SIGKILL");
  await childExit(first);
  console.log("pulling the plug");
  await new Promise((resolveWait) => setTimeout(resolveWait, 1000));

  console.log("Starting a new child that resumes from the saved checkpoints\u2026");
  const second = spawnChild(root, true);
  await childExit(second);

  console.log("");
  console.log("Morning report:");
  console.log(readDemoReport(paths));

  const checks = await checkDemoResult(paths);
  console.log("");
  console.log("Checks:");
  let ok = true;
  for (const check of checks) {
    console.log(`  ${check.pass ? "\u2705" : "\u274c"} ${check.name} (${check.detail})`);
    if (!check.pass) ok = false;
  }

  console.log("");
  const logPath = latestLogPath(paths);
  if (options.keep) {
    console.log(`Log: ${logPath ?? "(none)"}`);
  } else {
    console.log("Log (task start, checkpoint, kill and resume lines only):");
    const highlights = demoLogHighlights(paths, tasks.map((t) => t.id));
    console.log(highlights.length ? highlights.join("\n") : "(none)");
  }
  console.log(ok ? "All checks passed." : "Some checks failed.");

  if (!options.keep) rmSync(root, { recursive: true, force: true });
  else console.log(`Kept the temp folder: ${root}`);

  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args[0] === "--child") {
    const childRoot = args[1];
    const resume = args[2] === "resume";
    const paths: DemoPaths = {
      root: childRoot,
      demoApp: join(childRoot, "demo-app"),
      dataDir: join(childRoot, "data"),
      runsDir: join(childRoot, "runs"),
      gitStateFile: join(childRoot, "fake-github-state.json"),
      tirionBin: join(childRoot, "bin", "tirion"),
      tirionCallsLog: join(childRoot, "bin", "calls.log"),
    };
    await runDemoNight(paths, resume);
    process.exit(0);
  } else {
    process.exit(await runDemo({ keep: args.includes("--keep") }));
  }
}
