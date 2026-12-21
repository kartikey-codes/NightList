// Implementations of the interfaces in types.ts that call the Python CLIs through runPy.
import { PyExitError, runPy } from "./py.ts";
import type { PyOptions } from "./py.ts";
import type {
  CommitInfo,
  ForkCandidate,
  ForkCheckResult,
  ForksOps,
  ForkSetupResult,
  GitOps,
  LogEvent,
  MarkPatch,
  NewTask,
  ParsedList,
  PrInfo,
  RequeueResult,
  RunLog,
  SonarGateResult,
  SonarIssue,
  SonarOps,
  Task,
  TaskStatus,
  TaskStore,
  WorktreeInfo,
} from "./types.ts";

interface Reply {
  ok: boolean;
}

export interface PyAdapterOptions extends PyOptions {
  /** Where logs go (RUNS_DIR). Defaults to ./runs. */
  runsDir?: string;
  /** Path to repos.yaml. Defaults to ./repos.yaml. */
  reposFile?: string;
}

export class PyTaskStore implements TaskStore {
  private readonly options: PyOptions;
  constructor(options: PyAdapterOptions = {}) {
    this.options = options;
  }

  async add(tasks: NewTask[]): Promise<{ added: string[]; duplicates: string[] }> {
    return runPy("queue", ["add", "--json", JSON.stringify(tasks)], this.options);
  }

  async list(status?: TaskStatus): Promise<Task[]> {
    const out = await runPy<{ tasks: Task[] }>("queue", ["list", ...(status ? ["--status", status] : [])], this.options);
    return out.tasks;
  }

  async get(id: string): Promise<Task | null> {
    const tasks = await this.list();
    return tasks.find((task) => task.id === id) ?? null;
  }

  async mark(id: string, patch: MarkPatch): Promise<Task> {
    const args = ["mark", id];
    const flag = (name: string, value: string | number | undefined) => {
      if (value !== undefined) args.push(name, String(value));
    };
    flag("--status", patch.status);
    flag("--step", patch.step);
    flag("--branch", patch.branch);
    flag("--base", patch.base);
    flag("--worktree", patch.worktree);
    flag("--pr-url", patch.prUrl);
    flag("--pr-number", patch.prNumber);
    flag("--reason", patch.reason);
    flag("--summary", patch.summary);
    flag("--provider", patch.provider);
    flag("--gate", patch.gate);
    if (patch.addAttempt) args.push("--add-attempt");
    return (await runPy<{ task: Task }>("queue", args, this.options)).task;
  }

  async requeue(ids?: string[]): Promise<RequeueResult> {
    const args = ids === undefined ? ["requeue", "--all"] : ["requeue", ...ids];
    const out = await runPy<RequeueResult & Reply>("queue", args, this.options);
    return { requeued: out.requeued, skipped: out.skipped };
  }

  async carry(reason: string): Promise<string[]> {
    return (await runPy<{ carried: string[] }>("queue", ["carry", "--reason", reason], this.options)).carried;
  }
}

export class PyRunLog implements RunLog {
  private readonly options: PyOptions;
  private readonly runsDir: string;
  constructor(options: PyAdapterOptions = {}) {
    this.options = options;
    this.runsDir = options.runsDir ?? "runs";
  }

  async log(agent: string, message: string, task?: string): Promise<void> {
    const args = ["--runs-dir", this.runsDir, "write", "--agent", agent];
    if (task) args.push("--task", task);
    args.push("--", message);
    try {
      await runPy("log", args, this.options);
    } catch (error) {
      // A broken log must not stop the night; say so on stderr and carry on.
      console.error(`[nightlist] could not write log line: ${(error as Error).message}`);
    }
  }

  /** Every event ever written to events.jsonl (the Reporter builds NightRecord from these). */
  async readEvents(): Promise<LogEvent[]> {
    try {
      const out = await runPy<{ events: LogEvent[] }>("log", ["--runs-dir", this.runsDir, "tail", "--all"], this.options);
      return out.events ?? [];
    } catch {
      return [];
    }
  }
}

export class PyGitOps implements GitOps {
  private readonly options: PyOptions;
  private readonly reposFile: string;
  constructor(options: PyAdapterOptions = {}) {
    this.options = { timeoutMs: 15 * 60_000, ...options };
    this.reposFile = options.reposFile ?? "repos.yaml";
  }

  createWorktree(repo: string, taskId: string): Promise<WorktreeInfo> {
    return runPy("github", ["--repos", this.reposFile, "worktree", "--repo", repo, "--task", taskId], this.options);
  }

  commit(worktree: string, message: string, base?: string): Promise<CommitInfo> {
    const args = ["commit", "--worktree", worktree, "--message", message, ...(base ? ["--base", base] : [])];
    return runPy("github", ["--repos", this.reposFile, ...args], this.options);
  }

  publish(repo: string, taskId: string, title: string, body: string): Promise<PrInfo> {
    const args = ["--repos", this.reposFile, "publish", "--repo", repo, "--task", taskId, "--title", title, "--body", body];
    return runPy("github", args, this.options);
  }

  async changedFiles(worktree: string): Promise<string[]> {
    const args = ["--repos", this.reposFile, "changed-files", "--worktree", worktree];
    return (await runPy<{files: string[]}>("github", args, this.options)).files;
  }

  async diffStat(worktree: string, base: string): Promise<{ total: number }> {
    const args = ["--repos", this.reposFile, "diff-stat", "--worktree", worktree, "--base", base];
    return runPy<{ total: number }>("github", args, this.options);
  }

  async revertFile(worktree: string, path: string): Promise<void> {
    const args = ["--repos", this.reposFile, "revert-file", "--worktree", worktree, "--path", path];
    await runPy("github", args, this.options);
  }

  async markReady(repo: string, prNumber: string | number): Promise<void> {
    const args = ["--repos", this.reposFile, "ready", "--repo", repo, "--pr", String(prNumber)];
    await runPy("github", args, this.options);
  }

  async mergeBranch(repo: string, branch: string, title: string): Promise<{ merged: boolean; sha: string; base: string }> {
    const args = ["--repos", this.reposFile, "merge", "--repo", repo, "--branch", branch, "--title", title];
    return runPy("github", args, this.options);
  }
}

/** SonarQube Cloud queries, run through `python -m nightlist.sonar` (nightlist/sonar.py). */
export class PySonarOps implements SonarOps {
  private readonly options: PyOptions;
  constructor(options: PyAdapterOptions = {}) {
    this.options = options;
  }

  async gate(project: string, pr: string | number): Promise<SonarGateResult> {
    const out = await runPy<{ ok: boolean; status?: SonarGateResult["status"]; conditions?: unknown[]; error?: string }>(
      "sonar",
      ["gate", "--project", project, "--pr", String(pr)],
      this.options,
    );
    if (out.ok === false) throw new Error(out.error ?? "sonar gate failed");
    return { status: out.status ?? "PENDING", conditions: out.conditions ?? [] };
  }

  async prIssues(project: string, pr: string | number): Promise<SonarIssue[]> {
    const out = await runPy<{ ok: boolean; issues?: SonarIssue[]; error?: string }>(
      "sonar",
      ["pr-issues", "--project", project, "--pr", String(pr)],
      this.options,
    );
    if (out.ok === false) throw new Error(out.error ?? "sonar pr-issues failed");
    return out.issues ?? [];
  }

  async backlog(project: string, limit: number): Promise<SonarIssue[]> {
    const out = await runPy<{ ok: boolean; issues?: SonarIssue[]; error?: string }>(
      "sonar",
      ["backlog", "--project", project, "--limit", String(limit)],
      this.options,
    );
    if (out.ok === false) throw new Error(out.error ?? "sonar backlog failed");
    return out.issues ?? [];
  }

  async hasAnalysis(project: string): Promise<boolean> {
    const out = await runPy<{ ok: boolean; analyzed?: boolean; error?: string }>(
      "sonar",
      ["has-analysis", "--project", project],
      this.options,
    );
    if (out.ok === false) throw new Error(out.error ?? "sonar has-analysis failed");
    return out.analyzed ?? false;
  }
}

/** The fork lane's candidate checks and setup, run through `python -m nightlist.forks` (nightlist/forks.py). */
export class PyForksOps implements ForksOps {
  private readonly options: PyOptions;
  private readonly file: string;
  constructor(options: PyAdapterOptions = {}, file = "forks.yaml") {
    this.options = options;
    this.file = file;
  }

  async candidates(): Promise<ForkCandidate[]> {
    const out = await runPy<{ ok: boolean; candidates?: ForkCandidate[]; error?: string }>(
      "forks",
      ["--file", this.file, "candidates"],
      this.options,
    );
    if (out.ok === false) throw new Error(out.error ?? "forks candidates failed");
    return out.candidates ?? [];
  }

  async check(upstream: string): Promise<ForkCheckResult> {
    try {
      return await runPy("forks", ["--file", this.file, "check", "--upstream", upstream], this.options);
    } catch (error) {
      if (error instanceof PyExitError && error.output) return error.output as ForkCheckResult;
      throw error;
    }
  }

  async setup(upstream: string): Promise<ForkSetupResult> {
    try {
      const out = await runPy<{ ok: boolean; name?: string; github?: string; sonar_project_key?: string; error?: string }>(
        "forks",
        ["--file", this.file, "setup", "--upstream", upstream],
        this.options,
      );
      return { ok: out.ok, name: out.name, github: out.github, sonarProjectKey: out.sonar_project_key, error: out.error };
    } catch (error) {
      if (error instanceof PyExitError && error.output && typeof error.output === "object") {
        const out = error.output as { ok: boolean; error?: string };
        return { ok: out.ok, error: out.error };
      }
      throw error;
    }
  }
}

/** Run nightlist/parse_list.py on a Telegram message. */
export async function parseList(text: string, options: PyAdapterOptions = {}): Promise<ParsedList> {
  const reposFile = options.reposFile ?? "repos.yaml";
  const out = await runPy<ParsedList & Reply>("parse_list", ["--repos", reposFile, "--text", text], options);
  return { tasks: out.tasks, unclear: out.unclear };
}
