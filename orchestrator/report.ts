// The Reporter agent: NightRecord built from the task store and the run log, the morning report,
// and the Approve/Review/Ask commands.
//
// The brief asked for inline Telegram buttons, but Omega's Telegram integration only decodes text
// messages — "Inline mode, buttons, payments or files" are explicitly not decoded (omega-docs,
// integrations/channels/telegram#when-not-to-use). So those three actions are exposed as plain
// commands (/approve, /review, /ask) instead of a real inline keyboard; telegram.ts wires them in.
import { agent } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import { getOmegaModel, isLlmAvailable, runLlmAgent } from "./llm.ts";
import { oneLine } from "./agents.ts";
import type { GitOps, LogEvent, RunLog, Task } from "./types.ts";

export type { LogEvent } from "./types.ts";

export type Lane = "security" | "normal";

export interface NightRecordTask {
  id: string;
  repo: string;
  title: string;
  status: Task["status"];
  prUrl?: string;
  prNumber?: string | number;
  gate?: string;
  reason?: string;
  provider?: string;
  retries: number;
  lane: Lane;
}

export interface NightRecordCounts {
  tasks: number;
  tirionRuns: number;
  resumes: number;
  fallbacks: number;
  crashes: number;
  prsWaitingReview: number;
}

/** The facts the Reporter agent is allowed to talk about; it never invents a number or a link. */
export interface NightRecord {
  nightKey: string;
  windowStart: Date | null;
  windowEnd: Date | null;
  tasks: NightRecordTask[];
  counts: NightRecordCounts;
  whatWentWrong: string[];
}

export interface BuildNightRecordOptions {
  nightKey?: string;
  /** Kept for callers that still pass it; a task's own `lane` decides its section now. */
  securityRepos?: ReadonlySet<string>;
  /** Only tasks touched and events logged at or after this time belong to the night. */
  since?: Date | null;
}

const atOrAfter = (iso: string | undefined, since: Date) => {
  const time = iso ? new Date(iso).getTime() : NaN;
  return !Number.isNaN(time) && time >= since.getTime();
};

/** The most recent time the clock read `start` (hours, minutes), at or before `now`: when tonight's (or last night's) run began. */
export function lastNightStart(now: Date, start: { hours: number; minutes: number }): Date {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), start.hours, start.minutes, 0, 0);
  return today.getTime() <= now.getTime() ? today : new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, start.hours, start.minutes, 0, 0);
}

/** Builds the record from the records only: the task store and the run log's events. */
export function buildNightRecord(allTasks: Task[], allEvents: LogEvent[], options: BuildNightRecordOptions = {}): NightRecord {
  const since = options.since ?? null;
  const tasks = since ? allTasks.filter((task) => atOrAfter(task.updated_at ?? task.added_at, since)) : allTasks;
  const events = since ? allEvents.filter((event) => atOrAfter(event.ts, since)) : allEvents;
  const recordTasks: NightRecordTask[] = tasks.map((task) => ({
    id: task.id,
    repo: task.repo,
    title: task.title,
    status: task.status,
    prUrl: task.pr_url,
    prNumber: task.pr_number,
    gate: task.gate,
    reason: task.reason,
    provider: task.provider,
    retries: Math.max(0, (task.attempts ?? 1) - 1),
    lane: task.lane === "security" ? "security" : "normal",
  }));

  const times = events
    .map((event) => new Date(event.ts))
    .filter((date) => !Number.isNaN(date.getTime()));
  const windowStart = times.length ? new Date(Math.min(...times.map((date) => date.getTime()))) : null;
  const windowEnd = times.length ? new Date(Math.max(...times.map((date) => date.getTime()))) : null;

  const whatWentWrong: string[] = [];
  let tirionRuns = 0;
  let resumes = 0;
  let fallbacks = 0;
  let crashes = 0;
  let llmDown = false;
  const repoOf = (taskId?: string | null) => tasks.find((task) => task.id === taskId)?.repo ?? taskId ?? "?";
  for (const event of events) {
    const message = event.message ?? "";
    // One "running tirion" line per Builder run; resumes and fallbacks are noted on its result line.
    if (event.agent === "builder" && message.startsWith("running tirion")) tirionRuns += 1;
    if (event.agent === "builder" && message.startsWith("tirion ")) {
      const resumed = /after (\d+) resume/.exec(message);
      if (resumed) {
        resumes += Number(resumed[1]);
        whatWentWrong.push(`${repoOf(event.task)}: Claude stream dropped, resumed ${resumed[1]}x in the same session`);
      }
      const fellBack = /via (\S+) fallback/.exec(message);
      if (fellBack) {
        fallbacks += 1;
        whatWentWrong.push(`${repoOf(event.task)}: moved to the ${fellBack[1]} fallback`);
      }
    }
    if (message.startsWith("llm: unavailable")) llmDown = true;
    if (message === "resuming from checkpoints") {
      crashes += 1;
      whatWentWrong.push("the crew restarted and picked up again from the last checkpoint");
    }
    if (message.includes("guardrail:")) {
      whatWentWrong.push(`${event.task ? `${repoOf(event.task)}: ` : ""}${oneLine(message.slice(message.indexOf("guardrail:")), 120)}`);
    }
  }
  if (llmDown) whatWentWrong.push("the Omega agents could not reach Gemini, so Intake and the report used the rule-based versions");

  const prsWaitingReview = recordTasks.filter(
    (task) => task.status === "pr_opened" || (task.status === "done" && task.gate === "passed"),
  ).length;

  return {
    nightKey: options.nightKey ?? "",
    windowStart,
    windowEnd,
    tasks: recordTasks,
    counts: { tasks: recordTasks.length, tirionRuns, resumes, fallbacks, crashes, prsWaitingReview },
    whatWentWrong,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatClock(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatDuration(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h${pad2(minutes)}m` : `${hours}h`;
}

function formatHeadline(record: NightRecord): string {
  if (!record.windowStart || !record.windowEnd) {
    return `Night of ${record.nightKey || "tonight"}: no activity logged.`;
  }
  const day = record.windowStart.toLocaleDateString("en-US", { day: "numeric", month: "short" });
  const duration = formatDuration(record.windowEnd.getTime() - record.windowStart.getTime());
  return `Night of ${day}, ${formatClock(record.windowStart)}-${formatClock(record.windowEnd)} (${duration})`;
}

function shippedLine(task: NightRecordTask): string {
  const gate = task.gate === "passed"
    ? "passed"
    : task.gate === "no SonarQube project"
      ? "no SonarQube project"
      : task.gate === "not analysed in time"
        ? "not analysed in time"
        : "pending";
  return `${task.repo}: ${task.title} ${task.prUrl ?? ""} (${gate})`.replace(/\s+\(/, " (").trim();
}

function didntMakeItLine(task: NightRecordTask): string {
  const next = task.status === "carried" ? "carried to tonight" : task.status === "failed" ? `/retry ${task.id}` : "needs a decision";
  return `${task.repo}: ${task.title} - ${oneLine(task.reason || "no reason recorded", 80)} (${next})`;
}

const DEFAULT_CLOSING_LINE = "Another night's work is in; sleep well.";

/** The deterministic report text, with `closingLine` slotted in at the end. Every number and link
 * in it comes straight from `record`; the Reporter agent only ever supplies `closingLine`. */
export function formatMorningReport(record: NightRecord, closingLine: string = DEFAULT_CLOSING_LINE): string {
  const shipped = record.tasks.filter((task) => task.lane === "normal" && (task.status === "done" || task.status === "pr_opened"));
  const security = record.tasks.filter((task) => task.lane === "security" && (task.status === "done" || task.status === "pr_opened"));
  const didnt = record.tasks.filter((task) => task.status === "failed" || task.status === "carried");

  const lines: string[] = [formatHeadline(record), ""];
  lines.push("Shipped:");
  lines.push(...(shipped.length ? shipped.map((task) => `- ${shippedLine(task)}`) : ["- nothing shipped tonight"]));
  lines.push("");
  lines.push("Security lane:");
  lines.push(...(security.length ? security.map((task) => `- ${shippedLine(task)}`) : ["- nothing in the security lane tonight"]));
  lines.push("");
  lines.push("Didn't make it:");
  lines.push(...(didnt.length ? didnt.map((task) => `- ${didntMakeItLine(task)}`) : ["- everything queued finished or is still running"]));

  if (record.whatWentWrong.length) {
    lines.push("");
    lines.push("What went wrong:");
    lines.push(...record.whatWentWrong.map((line) => `- ${line}`));
  }

  lines.push("");
  lines.push(
    `Numbers: ${record.counts.tasks} task(s), ${record.counts.tirionRuns} Tirion run(s), ${record.counts.resumes} resume(s), ` +
      `${record.counts.fallbacks} fallback(s), ${record.counts.crashes} crash(es), ${record.counts.prsWaitingReview} PR(s) waiting for review.`,
  );
  lines.push("");
  lines.push(closingLine);
  return lines.join("\n");
}

function tokensIn(text: string): Set<string> {
  const numbers = text.match(/\d+(\.\d+)?/g) ?? [];
  const links = text.match(/https?:\/\/\S+/g) ?? [];
  return new Set([...numbers, ...links]);
}

/** True when every number and every link `candidate` contains already appears somewhere in the
 * deterministic report for `record` — the model never gets to invent one. */
export function isGroundedInRecord(candidate: string, record: NightRecord): boolean {
  const allowed = tokensIn(formatMorningReport(record, ""));
  for (const token of tokensIn(candidate)) {
    if (!allowed.has(token)) return false;
  }
  return true;
}

export interface ReporterOptions {
  llmProvider?: ModelProvider;
  log?: RunLog;
}

/** One short, light closing line for the morning report. Falls back to a fixed sentence when the
 * model is unavailable, invents a number/link NightRecord does not have, or fails outright. */
export async function reporterClosingLine(record: NightRecord, options: ReporterOptions = {}): Promise<string> {
  if (!isLlmAvailable(options.llmProvider)) return DEFAULT_CLOSING_LINE;

  const reporterAgent = agent({
    name: "Reporter",
    instructions: [
      "You write ONE short, light closing line for NightList's morning Telegram report.",
      "Plain words, at most one emoji in the whole line, never an emoji wall.",
      "Every number and link in the report is inserted by code, from the facts you are given; you",
      "never invent a number or a link of your own. Return only that one sentence, nothing else.",
    ].join(" "),
    model: getOmegaModel(),
    tools: [],
  });

  const summary = `Tonight: ${record.counts.tasks} task(s), ${record.counts.tirionRuns} Tirion run(s), ` +
    `${record.counts.resumes} resume(s), ${record.counts.fallbacks} Gemini fallback(s), ${record.counts.crashes} crash(es).`;

  const result = await runLlmAgent({
    agent: reporterAgent,
    input: summary,
    provider: options.llmProvider,
    logName: "reporter",
    log: options.log?.log ? options.log.log.bind(options.log) : undefined,
  });
  if (!result) return DEFAULT_CLOSING_LINE;

  const text = (typeof result.content === "string" ? result.content : String(result.content ?? "")).trim();
  if (!text || !isGroundedInRecord(text, record)) {
    await options.log?.log("reporter", "model text had an unverified number or link; using the deterministic closing line");
    return DEFAULT_CLOSING_LINE;
  }
  return text;
}

/** The full morning report: the deterministic sections plus the Reporter agent's closing line. */
export async function morningReport(record: NightRecord, options: ReporterOptions = {}): Promise<string> {
  return formatMorningReport(record, await reporterClosingLine(record, options));
}

export interface ApproveDeps {
  git: Pick<GitOps, "markReady">;
  log: RunLog;
  record: NightRecord;
}

/** "Approve": marks this night's draft PRs whose gate passed as ready for review. */
export async function handleApprove(deps: ApproveDeps): Promise<string> {
  const ready = deps.record.tasks.filter((task) => task.status === "done" && task.gate === "passed" && task.prNumber !== undefined);
  if (!ready.length) return "No draft PRs with a passed gate tonight.";
  const lines: string[] = [];
  for (const task of ready) {
    try {
      // The queue stores pr_number as text; gh wants the number.
      await deps.git.markReady(task.repo, Number(task.prNumber));
      await deps.log.log("reporter", `marked ready for review: ${task.prUrl ?? task.prNumber}`, task.id);
      lines.push(`${task.repo}: ${task.title} ${task.prUrl ?? ""}`.trim());
    } catch (error) {
      lines.push(`${task.repo}: ${task.title} - could not mark ready (${(error as Error).message})`);
    }
  }
  return ["Marked ready for review:", ...lines.map((line) => `- ${line}`)].join("\n");
}

/** "Review": every PR link tonight, with its diffstat-shaped one-liner from the record. */
export function handleReview(record: NightRecord): string {
  const withPr = record.tasks.filter((task) => task.prUrl);
  if (!withPr.length) return "Nothing with a PR to review tonight.";
  return withPr.map((task) => `${task.repo}: ${task.title}\n${task.prUrl}`).join("\n\n");
}

/** "Ask": the operator's next message answered by the Reporter agent from NightRecord only. */
export async function handleAsk(question: string, record: NightRecord, options: ReporterOptions = {}): Promise<string> {
  const trimmed = question.trim();
  if (!trimmed) return "Ask a question about tonight's report, e.g. /ask why did the portfolio task fail?";
  if (!isLlmAvailable(options.llmProvider)) return formatMorningReport(record);

  const askAgent = agent({
    name: "Reporter",
    instructions: [
      "Answer the operator's question about last night using ONLY the NightRecord JSON you are given.",
      "Never invent a fact, a number or a link that is not in it. If the record does not say, say so plainly.",
      "Keep the answer short and in plain words.",
    ].join(" "),
    model: getOmegaModel(),
    tools: [],
  });

  const result = await runLlmAgent({
    agent: askAgent,
    input: `NightRecord: ${JSON.stringify(record)}\n\nQuestion: ${trimmed}`,
    provider: options.llmProvider,
    logName: "reporter",
    log: options.log?.log ? options.log.log.bind(options.log) : undefined,
  });
  if (!result) return formatMorningReport(record);

  const text = (typeof result.content === "string" ? result.content : String(result.content ?? "")).trim();
  return text || formatMorningReport(record);
}
