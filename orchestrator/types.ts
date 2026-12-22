// Shapes shared across the orchestrator. They mirror what the Python CLIs print.

export type TaskStatus = "queued" | "running" | "built" | "pr_opened" | "done" | "failed" | "carried";
/** The checkpoint: the last step that finished. `gate_waiting` is set once the Gatekeeper starts
 * polling the SonarQube quality gate; `gate_passed` only once the gate actually came back OK. */
export type TaskStep = "worktree" | "tirion" | "built" | "pr_opened" | "gate_waiting" | "gate_passed";

export const STEP_ORDER: readonly TaskStep[] = ["worktree", "tirion", "built", "pr_opened", "gate_waiting", "gate_passed"];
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
  /** "user" (the default) or "security": a task the security lane queued from a SonarQube finding. */
  lane?: "user" | "security";
  /** Where a security-lane task came from ("sonar") and the finding it fixes. */
  source?: string;
  rule?: string;
  file?: string;
  line?: number | null;
  /** The finding's message (the rule's description for this location), when known. */
  message?: string;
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
  provider?: string;
  /** SonarQube quality gate outcome, in plain words: "passed", "no SonarQube project", "not analysed in time". */
  gate?: string;
  /** The night (see `dateKey` of the run's start minus 12h) this task was last given its one extra
   * same-night retry after a dropped Claude connection, so a restart does not retry it twice. */
  retried_night?: string;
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
  provider?: string;
  gate?: string;
  retriedNight?: string;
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

/** The SonarQube Cloud quality gate for a pull request (nightlist/sonar.py). */
export interface SonarGateResult {
  status: "OK" | "ERROR" | "NONE" | "PENDING";
  conditions: unknown[];
}

export interface SonarIssue {
  rule: string;
  severity: string;
  file: string;
  line: number | null;
  message: string;
}

export interface SonarFailedCondition {
  metric: string;
  actual: string;
  threshold: string;
}

/** Open findings on a project's main branch, plus any failed quality gate conditions (nightlist/sonar.py `findings`). */
export interface SonarFindings {
  findings: SonarIssue[];
  failedConditions: SonarFailedCondition[];
}

/** SonarQube Cloud queries the Gatekeeper and the security lane make (nightlist/sonar.py). */
export interface SonarOps {
  gate(project: string, pr: string | number): Promise<SonarGateResult>;
  prIssues(project: string, pr: string | number): Promise<SonarIssue[]>;
  /** Open VULNERABILITY issues and TO_REVIEW hotspots on the main branch, most severe first. */
  backlog(project: string, limit: number): Promise<SonarIssue[]>;
  /** Open findings and failed gate conditions on the main branch, for the Builder's brief. */
  findings(project: string, limit: number): Promise<SonarFindings>;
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
  changedFiles(worktree: string): Promise<string[]>;
  diffStat(worktree: string, base: string): Promise<{ total: number }>;
  revertFile(worktree: string, path: string): Promise<void>;
  /** Takes a draft PR out of draft (`gh pr ready`); the morning report's Approve button. */
  markReady(repo: string, prNumber: string | number): Promise<void>;
  /** Line ranges (1-based, inclusive) each committed file gained since it left `origin/<base>`. */
  addedLines(worktree: string, base: string): Promise<Record<string, Array<[number, number]>>>;
}

/** One line of `nightlist/log.py`'s events.jsonl. */
export interface LogEvent {
  ts: string;
  agent: string;
  task: string | null;
  message: string;
}
