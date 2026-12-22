// Test fixtures: a fake `tirion` script, fake git/GitHub operations and a crew wired to the real
// Python queue and log (in a temp dir).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PyRunLog, PyTaskStore } from "../../orchestrator/adapters.ts";
import type { CrewDeps } from "../../orchestrator/agents.ts";
import type {
  CommitInfo,
  GitOps,
  NewTask,
  ParsedList,
  PrInfo,
  SonarFindings,
  SonarGateResult,
  SonarIssue,
  SonarOps,
  WorktreeInfo,
} from "../../orchestrator/types.ts";

export type TirionMode = "ok" | "nochange" | "fail" | "retry" | "timeout" | "garbage";
export type SecretsMode = "clean" | "found" | "unavailable" | "problem";

// `secrets scan` is handled separately from the build modes above: it logs to its own file so the
// build-launch counters in tests stay about Tirion build runs only.
const FAKE_TIRION = `#!/bin/bash
here="$(cd "$(dirname "$0")" && pwd)"
if [ "$1" = "secrets" ] && [ "$2" = "scan" ]; then
  echo "$@" >> "$here/secrets-calls.log"
  secrets_mode="$(cat "$here/secrets-mode" 2>/dev/null || echo clean)"
  if [ "$secrets_mode" = "unavailable" ]; then
    exit 127
  fi
  if [ "$3" = "--help" ]; then
    echo "usage: tirion secrets scan [--json] <path>"
    exit 0
  fi
  if [ "$secrets_mode" = "found" ]; then
    echo '{"data":{"complete":true,"selected_files":1,"findings":[{"path":"config.py","line":3,"name":"AWS_SECRET_ACCESS_KEY"}],"omitted_findings":0,"diagnostics":[]}}'
    exit 1
  fi
  if [ "$secrets_mode" = "problem" ]; then
    echo '{"data":{"complete":true,"selected_files":1,"findings":[],"omitted_findings":1,"diagnostics":[]}}'
    exit 1
  fi
  exit 0
fi
echo "$@" >> "$here/calls.log"
env > "$here/last-env.txt"
mode="$(cat "$here/mode" 2>/dev/null || echo ok)"
while [ $# -gt 0 ]; do
  if [ "$1" = "--cd" ]; then cd "$2"; fi
  shift
done
case "$mode" in
  ok) echo change >> changed.txt
      echo '{"schema_version":1,"outcome":{"status":"succeeded"},"exit_code":0,"final_text":"Added a README","session_id":"sess_abc","usage":{"input_tokens":10}}'
      exit 0;;
  nochange) echo '{"outcome":{"status":"succeeded"},"final_text":"nothing needed doing","session_id":"sess_abc"}'; exit 0;;
  fail) echo '{"outcome":{"status":"failed"},"exit_code":1,"error":"the model gave up"}'; exit 1;;
  retry) echo '{"outcome":{"status":"failed"},"error":"connection lost"}'; exit 75;;
  timeout) exit 143;;
  garbage) echo "this is not json"; exit 0;;
esac
`;

export function makeTirion(dir: string): {
  bin: string;
  setMode(mode: TirionMode): void;
  setSecretsMode(mode: SecretsMode): void;
  calls(): string[];
  secretsCalls(): string[];
  lastEnv(): string;
} {
  const bin = join(dir, "tirion");
  writeFileSync(bin, FAKE_TIRION);
  chmodSync(bin, 0o755);
  return {
    bin,
    setMode: (mode) => writeFileSync(join(dir, "mode"), mode),
    setSecretsMode: (mode) => writeFileSync(join(dir, "secrets-mode"), mode),
    calls: () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : []),
    secretsCalls: () => (existsSync(join(dir, "secrets-calls.log")) ? readFileSync(join(dir, "secrets-calls.log"), "utf8").trim().split("\n") : []),
    lastEnv: () => readFileSync(join(dir, "last-env.txt"), "utf8"),
  };
}

export interface FakeGit extends GitOps {
  worktrees: string[];
  commits: string[];
  published: string[];
  /** ahead count the next commit reports */
  ahead: number;
  failPublish?: string;
  readyCalls: Array<{ repo: string; prNumber: string | number }>;
}

export function makeGit(root: string): FakeGit {
  const git: FakeGit = {
    worktrees: [],
    commits: [],
    published: [],
    ahead: 1,
    readyCalls: [],
    async createWorktree(repo: string, taskId: string): Promise<WorktreeInfo> {
      const worktree = join(root, "worktrees", taskId);
      mkdirSync(worktree, { recursive: true });
      git.worktrees.push(`${repo}:${taskId}`);
      return { worktree, branch: `nightlist/${taskId}`, base: "main" };
    },
    async commit(_worktree: string, message: string): Promise<CommitInfo> {
      git.commits.push(message);
      return { committed: git.ahead > 0, sha: "0123456789abcdef", ahead: git.ahead };
    },
    async publish(repo: string, taskId: string): Promise<PrInfo> {
      if (git.failPublish) throw new Error(git.failPublish);
      git.published.push(taskId);
      const existing = git.published.filter((id) => id === taskId).length > 1;
      return {
        url: `https://github.com/me/${repo}/pull/${git.published.length}`,
        number: git.published.length,
        created: !existing,
        branch: `nightlist/${taskId}`,
        base: "main",
      };
    },
    async changedFiles(): Promise<string[]> {
      return ["src/app.ts"];
    },
    async diffStat(): Promise<{ total: number }> {
      return { total: 1 };
    },
    async revertFile(): Promise<void> {},
    async markReady(repo: string, prNumber: string | number): Promise<void> {
      git.readyCalls.push({ repo, prNumber });
    },
    async addedLines(): Promise<Record<string, Array<[number, number]>>> {
      return { "src/app.ts": [[1, 1_000_000]] };
    },
  };
  return git;
}

export const task = (id: string, repo = "app", title = `do ${id}`): NewTask => ({ id, repo, title, details: `${title} in detail` });

/** A fake SonarQube Cloud: scripted gate statuses and issues, no network. */
export interface FakeSonar extends SonarOps {
  /** Statuses `gate()` returns in order, one per call; the last repeats once exhausted. */
  gateStatuses: SonarGateResult["status"][];
  gateCalls: Array<{ project: string; pr: string | number }>;
  issues: SonarIssue[];
  backlogItems: SonarIssue[];
  backlogCalls: Array<{ project: string; limit: number }>;
  findingsResult: SonarFindings;
  findingsCalls: Array<{ project: string; limit: number }>;
  findingsError?: Error;
}

export function makeFakeSonar(
  gateStatuses: SonarGateResult["status"][] = ["OK"],
  issues: SonarIssue[] = [],
  backlogItems: SonarIssue[] = [],
  findingsResult: SonarFindings = { findings: [], failedConditions: [] },
): FakeSonar {
  const sonar: FakeSonar = {
    gateStatuses,
    gateCalls: [],
    issues,
    backlogItems,
    backlogCalls: [],
    findingsResult,
    findingsCalls: [],
    async gate(project, pr) {
      sonar.gateCalls.push({ project, pr });
      const index = Math.min(sonar.gateCalls.length - 1, sonar.gateStatuses.length - 1);
      const status = sonar.gateStatuses[Math.max(0, index)] ?? "PENDING";
      return { status, conditions: [] };
    },
    async prIssues() {
      return sonar.issues;
    },
    async backlog(project, limit) {
      sonar.backlogCalls.push({ project, limit });
      return sonar.backlogItems.slice(0, limit);
    },
    async findings(project, limit) {
      sonar.findingsCalls.push({ project, limit });
      if (sonar.findingsError) throw sonar.findingsError;
      return sonar.findingsResult;
    },
  };
  return sonar;
}

export interface Crew {
  dir: string;
  runsDir: string;
  dataDir: string;
  deps: CrewDeps;
  git: FakeGit;
  tirion: ReturnType<typeof makeTirion>;
  notices: string[];
  logText(): string;
  /** a second crew over the same files, as after a restart */
  restart(overrides?: Partial<CrewDeps>): CrewDeps;
}

export function makeCrew(overrides: Partial<CrewDeps> = {}): Crew {
  const dir = mkdtempSync(join(tmpdir(), "nightlist-crew-"));
  const runsDir = join(dir, "runs");
  const dataDir = join(dir, "data");
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const tirion = makeTirion(binDir);
  const git = makeGit(dir);
  const notices: string[] = [];
  const options = { env: { DATA_DIR: dataDir, RUNS_DIR: runsDir }, runsDir };
  const build = (extra: Partial<CrewDeps> & { allowedRepos?: string[] | (() => string[]) }): CrewDeps => ({
    store: new PyTaskStore(options),
    log: new PyRunLog(options),
    git,
    builder: {
      runsDir,
      timeoutSeconds: 60,
      tirionBin: tirion.bin,
      sourceEnv: { PATH: process.env.PATH, HOME: dir },
      retries: 1,
      retryDelayMs: 1,
      sleep: async () => undefined,
    },
    sonar: makeFakeSonar(),
    sonarProjectKeys: {},
    parse: async (): Promise<ParsedList> => ({ tasks: [], unclear: [] }),
    notify: async (text: string) => {
      notices.push(text);
    },
    ...extra,
    allowedRepos: typeof extra.allowedRepos === "function" ? extra.allowedRepos : () => (extra.allowedRepos ?? ["app"]),
  });
  return {
    dir,
    runsDir,
    dataDir,
    git,
    tirion,
    notices,
    deps: build(overrides),
    logText: () => {
      if (!existsSync(runsDir)) return "";
      return readdirSync(runsDir)
        .filter((name) => name.endsWith(".log"))
        .map((name) => readFileSync(join(runsDir, name), "utf8"))
        .join("");
    },
    restart: (extra = {}) => build(extra),
  };
}

/** A stand-in for api.telegram.org: serves queued updates once and records every call. */
export function fakeTelegram(updates: unknown[] = [], options: { tokenOk?: boolean } = {}) {
  const calls: Array<{ method: string; body: Record<string, unknown> | undefined }> = [];
  let delivered = false;
  let messageId = 100;
  const respond = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = /\/bot[^/]+\/(\w+)/.exec(String(url))?.[1] ?? "?";
    calls.push({ method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "getMe") return respond(options.tokenOk === false ? { ok: false, error_code: 401 } : { ok: true, result: { id: 1, username: "nightlist_bot" } });
    if (method === "getUpdates") {
      if (delivered) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return respond({ ok: true, result: [] });
      }
      delivered = true;
      return respond({ ok: true, result: updates });
    }
    if (method === "sendMessage") return respond({ ok: true, result: { message_id: ++messageId } });
    return respond({ ok: true, result: true });
  }) as typeof fetch;
  return {
    fetch: fetchFn,
    calls,
    /** everything the bot said, in order (sent or edited into place) */
    texts: () => calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").map((c) => String(c.body?.text)),
    chats: () => new Set(calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body?.chat_id))),
  };
}

export const message = (id: number, from: number, text: string, chatType = "private", chatId = from) => ({
  update_id: id,
  message: { message_id: id, from: { id: from }, chat: { id: chatId, type: chatType }, text },
});

export async function until(check: () => boolean, ms = 8000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for the condition");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

