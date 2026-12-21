// Implementations of the interfaces in types.ts that call the Python CLIs through runPy.
import { runPy } from "./py.ts";
import type { PyOptions } from "./py.ts";
import type {
  CommitInfo,
  GitOps,
  MarkPatch,
  NewTask,
  ParsedList,
  PrInfo,
  RequeueResult,
  RunLog,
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
}

/** Run nightlist/parse_list.py on a Telegram message. */
export async function parseList(text: string, options: PyAdapterOptions = {}): Promise<ParsedList> {
  const reposFile = options.reposFile ?? "repos.yaml";
  const out = await runPy<ParsedList & Reply>("parse_list", ["--repos", reposFile, "--text", text], options);
  return { tasks: out.tasks, unclear: out.unclear };
}
