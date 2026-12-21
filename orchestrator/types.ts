// Shapes shared across the orchestrator. They mirror what the Python CLIs print.

export type TaskStatus = "queued" | "running" | "built" | "pr_opened" | "done" | "failed" | "carried";
/** The checkpoint: the last step that finished. */
export type TaskStep = "worktree" | "tirion" | "built" | "pr_opened";

export const STEP_ORDER: readonly TaskStep[] = ["worktree", "tirion", "built", "pr_opened"];
export const IN_FLIGHT: readonly TaskStatus[] = ["running", "built", "pr_opened"];

/** True when `step` is at or past `target`: the work for `target` is already done. */
export function stepReached(step: TaskStep | null | undefined, target: TaskStep): boolean {
  return step != null && STEP_ORDER.indexOf(step) >= STEP_ORDER.indexOf(target);
}

export interface NewTask {
  id: string;
  repo: string;
  title: string;
  details: string;
}

export interface Task extends NewTask {
  status: TaskStatus;
  step: TaskStep | null;
  attempts: number;
  reason?: string;
  branch?: string;
  base?: string;
  worktree?: string;
  pr_url?: string;
  pr_number?: string | number;
  summary?: string;
  added_at?: string;
  updated_at?: string;
}

export interface Unclear {
  text: string;
  reason: string;
}

export interface ParsedList {
  tasks: NewTask[];
  unclear: Unclear[];
}

export interface MarkPatch {
  status?: TaskStatus;
  step?: TaskStep;
  addAttempt?: boolean;
  branch?: string;
  base?: string;
  worktree?: string;
  prUrl?: string;
  prNumber?: string | number;
  reason?: string;
  summary?: string;
}

/** The task queue (nightlist/queue.py). */
export interface TaskStore {
  add(tasks: NewTask[]): Promise<{ added: string[]; duplicates: string[] }>;
  list(status?: TaskStatus): Promise<Task[]>;
  get(id: string): Promise<Task | null>;
  mark(id: string, patch: MarkPatch): Promise<Task>;
  carry(reason: string): Promise<string[]>;
  /** Failed tasks back to queued (all failed tasks when `ids` is omitted); checkpoints are kept. */
  requeue(ids?: string[]): Promise<RequeueResult>;
}

export interface RequeueResult {
  requeued: Task[];
  skipped: Array<{ id: string; status: TaskStatus | null }>;
}

/** The run log (nightlist/log.py). Logging never throws. */
export interface RunLog {
  log(agent: string, message: string, task?: string): Promise<void>;
}

export interface WorktreeInfo {
  worktree: string;
  branch: string;
  base: string;
}

export interface CommitInfo {
  committed: boolean;
  sha: string;
  ahead: number;
}

export interface PrInfo {
  url: string;
  number: number;
  created: boolean;
  branch: string;
  base: string;
}

/** Git and GitHub work (nightlist/github.py). */
export interface GitOps {
  createWorktree(repo: string, taskId: string): Promise<WorktreeInfo>;
  commit(worktree: string, message: string, base?: string): Promise<CommitInfo>;
  publish(repo: string, taskId: string, title: string, body: string): Promise<PrInfo>;
}
