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
  /** The night's own log events, in the night's window: the only source for "The night" section. */
  events: LogEvent[];
  /** Clarifying questions still waiting on the operator (set by the caller; empty by default). */
  pendingQuestions?: string[];
}

export interface BuildNightRecordOptions {
  nightKey?: string;
  /** Kept for callers that still pass it; a task's own `lane` decides its section now. */
  securityRepos?: ReadonlySet<string>;
  /** Only tasks touched and events logged at or after this time belong to the night. */
  since?: Date | null;
  /** Clarifying questions still waiting on the operator, for the "Needs you today" section. */
  pendingQuestions?: string[];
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
  const timeOf = (event: LogEvent): Date | null => {
    const date = new Date(event.ts);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  const finishRegex = /^night finished|^Night shift finished/;
  const finishTimes = events.filter((event) => finishRegex.test(event.message ?? "")).map(timeOf).filter((d): d is Date => d !== null);
  const startTimes = events.filter((event) => (event.message ?? "") === "night run starting").map(timeOf).filter((d): d is Date => d !== null);
  const agentTimes = events.filter((event) => ["builder", "gatekeeper", "supervisor"].includes(event.agent)).map(timeOf).filter((d): d is Date => d !== null);
  const windowStart = startTimes.length
    ? new Date(Math.min(...startTimes.map((date) => date.getTime())))
    : times.length ? new Date(Math.min(...times.map((date) => date.getTime()))) : null;
  const windowEnd = finishTimes.length
    ? new Date(Math.max(...finishTimes.map((date) => date.getTime())))
    : agentTimes.length ? new Date(Math.max(...agentTimes.map((date) => date.getTime())))
    : times.length ? new Date(Math.max(...times.map((date) => date.getTime()))) : null;

  let tirionRuns = 0;
  let resumes = 0;
  let fallbacks = 0;
  let crashes = 0;
  let circuitBreakerPauses = 0;
  let llmDown = false;
  const guardrailCounts = new Map<string, number>();
  const circuitBreakerStopCounts = new Set<string>();
  const secretsScanTasks = new Set<string>();
  const protectedFilesReverted = new Set<string>();
  events.forEach((event, index) => {
    const message = event.message ?? "";
    // One "running tirion" line per Builder run; resumes and fallbacks are noted on its result line.
    if (event.agent === "builder" && message.startsWith("running tirion")) tirionRuns += 1;
    if (event.agent === "builder" && message.startsWith("tirion ")) {
      const resumed = /after (\d+) resume/.exec(message);
      if (resumed) resumes += Number(resumed[1]);
      const fellBack = /via (\S+) fallback/.exec(message);
      if (fellBack) fallbacks += 1;
    }
    if (message.startsWith("llm: unavailable")) llmDown = true;
    if (message === "resuming from checkpoints") crashes += 1;
    const revertedFile = /reverted protected file (\S+)/.exec(message);
    const stoppedAfter = /circuit breaker.*?(\d+) failures in a row/.exec(message);
    if (/pausing \d+ min/.test(message) && message.includes("circuit breaker")) {
      circuitBreakerPauses += 1;
    } else if (stoppedAfter) {
      circuitBreakerStopCounts.add(stoppedAfter[1]);
    } else if (/secrets scan found/.test(message)) {
      secretsScanTasks.add(event.task ?? `event-${index}`);
    } else if (revertedFile) {
      protectedFilesReverted.add(revertedFile[1]);
    } else if (message.includes("guardrail:")) {
      const text = oneLine(message.slice(message.indexOf("guardrail:")), 120);
      guardrailCounts.set(text, (guardrailCounts.get(text) ?? 0) + 1);
    }
  });

  // Plain-word bumps, each thing that happened joined into one line even when it happened several
  // times, so "nothing went wrong" is only ever said when none of them did.
  const whatWentWrong: string[] = [];
  if (crashes > 0) whatWentWrong.push(`the crew was killed and restarted ${plural(crashes, "time")}, picking up from the last checkpoint`);
  if (circuitBreakerPauses > 0) whatWentWrong.push(`the circuit breaker paused the run ${plural(circuitBreakerPauses, "time")}`);
  for (const n of circuitBreakerStopCounts) whatWentWrong.push(`the run stopped after ${n} failures in a row`);
  if (resumes > 0) whatWentWrong.push(`Claude dropped the connection ${plural(resumes, "time")}; the crew picked up where it was`);
  if (fallbacks > 0) whatWentWrong.push(`the crew switched to a fallback model ${plural(fallbacks, "time")}`);
  if (secretsScanTasks.size > 0) whatWentWrong.push(`the secrets check blocked ${plural(secretsScanTasks.size, "task")}`);
  for (const file of protectedFilesReverted) whatWentWrong.push(`changes to a protected file were undone: ${file}`);
  if (llmDown) whatWentWrong.push("the Omega agents could not reach Gemini, so Intake and the report used the rule-based versions");
  for (const [text, count] of guardrailCounts) {
    whatWentWrong.push(count > 1 ? `${text} (${plural(count, "time")})` : text);
  }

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
    events,
    pendingQuestions: options.pendingQuestions ?? [],
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** `1 task`, `3 tasks`: plain words, never "(s)". */
function plural(n: number, word: string, pluralWord: string = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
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

/** A night's finished tasks, plus what's still queued or running: good for the headline and for
 * deciding the closing line. */
function nightTally(record: NightRecord): { done: number; failed: number; carried: number; notFinished: number } {
  let done = 0;
  let failed = 0;
  let carried = 0;
  let notFinished = 0;
  for (const task of record.tasks) {
    if (task.status === "done") done += 1;
    else if (task.status === "failed") failed += 1;
    else if (task.status === "carried") carried += 1;
    else if (task.status === "queued" || task.status === "running" || task.status === "built") notFinished += 1;
  }
  return { done, failed, carried, notFinished };
}

function formatHeadline(record: NightRecord): string {
  const { done, failed, carried, notFinished } = nightTally(record);
  if (done + failed + carried + notFinished === 0) {
    return "Good morning! Nothing finished overnight.";
  }
  const duration = record.windowStart && record.windowEnd
    ? `, in ${formatDuration(record.windowEnd.getTime() - record.windowStart.getTime())}`
    : "";
  const notFinishedPart = notFinished > 0 ? `, ${plural(notFinished, "not finished", "not finished")}` : "";
  return `Good morning! ${done} done, ${failed} failed, ${carried} carried over${notFinishedPart}${duration}.`;
}

/** The plain-words reason NightList will say for a known failure/carry pattern; the raw text,
 * shortened and quoted, for anything it doesn't recognise. */
export function describeReason(reason: string | undefined): string {
  const text = reason || "";
  if (/^tirion retryable:/.test(text)) return "the Claude connection dropped repeatedly and the run gave up";
  if (/^tirion timeout:/.test(text)) return "it timed out";
  if (/^tirion made no changes/.test(text)) return "Tirion made no changes";
  if (/^guardrail: secrets scan found/.test(text)) return "a secrets scan found a secret on a line it added";
  if (/protected file/.test(text)) return "only a protected file was changed, so there was nothing left to commit";
  if (/^quality gate failed/.test(text)) return "the SonarQube quality gate failed";
  if (/^circuit breaker:.*failures in a row/.test(text)) {
    const n = /(\d+) failures in a row/.exec(text)?.[1];
    return `not started: the run stopped after ${n} failures in a row`;
  }
  if (/non-interactive prompt requested permission/.test(text)) return "Tirion asked for a permission and nobody was awake to answer";
  if (/usage cap reached|usage limit|rate limit/.test(text)) return "the nightly usage limit was reached";
  if (!text) return "no reason recorded";
  return `"${oneLine(text, 80)}"`;
}

/** What the operator should do about a failed or carried task. */
function nextStepFor(task: NightRecordTask): string {
  if (task.status === "carried") return "nothing: it runs again tonight";
  const reason = task.reason || "";
  if (/repo not in repos\.yaml|forks\.yaml/.test(reason)) return "fix the task text";
  if (task.prUrl) return "check the PR";
  return `/retry ${task.id}`;
}

function sonarResultLine(task: NightRecordTask): string {
  if (task.gate === "passed") return "SonarQube passed";
  if (task.gate === "no SonarQube project") return "SonarQube not checked (no SonarQube project for this repo)";
  if (task.gate === "not analysed in time") return "SonarQube not checked (not analysed in time)";
  if (!task.gate) return "SonarQube not checked";
  if (/failed/i.test(task.gate)) return "SonarQube failed";
  return task.gate; // an unknown value: shown as it is, not swallowed into "not checked"
}

/** One not-yet-finished task, for the "What went wrong" section: it isn't wrong, but it's missing
 * from the headline's done/failed/carried count unless it's called out. */
function notFinishedLine(task: NightRecordTask): string {
  const state = task.status === "queued" ? "still queued" : task.status === "running" ? "still running" : "still in progress";
  return `${task.repo}: ${oneLine(task.title, 60)} \u2014 ${state}`;
}

function doneLine(task: NightRecordTask): string {
  const pr = task.prUrl ? ` ${task.prUrl}` : " (no PR link)";
  return `${task.repo}: ${oneLine(task.title, 80)}${pr} \u2014 ${sonarResultLine(task)}`;
}

function wentWrongLine(task: NightRecordTask): string {
  return `${task.repo}: ${oneLine(task.title, 60)} \u2014 ${describeReason(task.reason)} (${nextStepFor(task)})`;
}

interface NightMoment {
  time: Date;
  label: string;
  essential: boolean;
}

/** The night's shape in at most 6 lines: start, pauses, kills/restarts, retries, finish, and the
 * longest quiet stretch over 30 minutes, if there was one. */
function nightTimeline(events: LogEvent[]): string[] {
  const moments: NightMoment[] = [];
  for (const event of events) {
    const time = new Date(event.ts);
    if (Number.isNaN(time.getTime())) continue;
    const message = event.message ?? "";
    if (message === "night run starting") {
      moments.push({ time, label: "started", essential: true });
    } else if (message === "resuming from checkpoints") {
      moments.push({ time, label: "the crew was killed and restarted from the last checkpoint", essential: true });
    } else if (/pausing \d+ min/.test(message) && message.includes("circuit breaker")) {
      const minutes = /pausing (\d+) min/.exec(message)?.[1];
      moments.push({ time, label: `circuit breaker paused the run${minutes ? ` for ${minutes} min` : ""}`, essential: true });
    } else if (message === "circuit breaker: resuming after the pause") {
      moments.push({ time, label: "resumed after the pause", essential: true });
    } else if (/after (\d+) resume/.test(message)) {
      const n = /after (\d+) resume/.exec(message)?.[1];
      moments.push({ time, label: `Claude reconnected after ${plural(Number(n), "resume")}`, essential: false });
    } else if (/^night finished|^Night shift finished/.test(message)) {
      moments.push({ time, label: "finished", essential: true });
    }
  }
  moments.sort((a, b) => a.time.getTime() - b.time.getTime());

  let chosen = moments;
  if (moments.length > 6) {
    const essential = moments.filter((m) => m.essential);
    const rest = moments.filter((m) => !m.essential);
    chosen = [...essential, ...rest].slice(0, 6).sort((a, b) => a.time.getTime() - b.time.getTime());
  }
  const lines = chosen.map((m) => `${formatClock(m.time)} \u2014 ${m.label}`);

  if (lines.length < 6 && moments.length >= 2) {
    let longestMs = 0;
    let gapStart: Date | null = null;
    let gapEnd: Date | null = null;
    for (let i = 1; i < moments.length; i++) {
      const gap = moments[i].time.getTime() - moments[i - 1].time.getTime();
      if (gap > longestMs) {
        longestMs = gap;
        gapStart = moments[i - 1].time;
        gapEnd = moments[i].time;
      }
    }
    if (longestMs > 30 * 60_000 && gapStart && gapEnd) {
      lines.push(`Longest quiet stretch: ${formatClock(gapStart)}-${formatClock(gapEnd)} (${formatDuration(longestMs)})`);
    }
  }
  return lines.slice(0, 6);
}

export const CLOSING_LINES = {
  restart: "Rough patch overnight (the crew had to restart), but the work is in. \ud83d\udd27",
  restartFailed: "Rough patch overnight (the crew had to restart); tomorrow's shift gets another run at the rest.",
  rough: "A hard night out there; tomorrow's shift gets another run at it.",
  clean: "Clean night, nothing left to clean up. Enjoy the coffee. \u2615",
  quiet: "Quiet one \u2014 the crew had nothing queued. Back on shift tonight.",
  default: "Another night's work is in; the night shift clocks out.",
} as const;

/** Picks the same closing line for the same record, by what actually happened: a restart beats a
 * rough night, which beats a quiet or clean one. Never claims "the work is in" when a task failed. */
export function pickDefaultClosingLine(record: NightRecord): string {
  const { done, failed, carried, notFinished } = nightTally(record);
  const unfinished = failed > 0 || carried > 0 || notFinished > 0;
  if (record.counts.crashes > 0) return unfinished ? CLOSING_LINES.restartFailed : CLOSING_LINES.restart;
  if (failed > 0 && failed >= done) return CLOSING_LINES.rough;
  if (done + failed + carried + notFinished === 0) return CLOSING_LINES.quiet;
  if (!unfinished && done > 0) return CLOSING_LINES.clean;
  return CLOSING_LINES.default;
}

/** The deterministic report text, with `closingLine` slotted in at the end. Every number and link
 * in it comes straight from `record`; the Reporter agent only ever supplies `closingLine`. */
export function formatMorningReport(record: NightRecord, closingLine?: string): string {
  const done = record.tasks.filter((task) => task.status === "done");
  const wrong = record.tasks.filter((task) => task.status === "failed" || task.status === "carried");
  const notFinished = record.tasks.filter(
    (task) => task.status === "queued" || task.status === "running" || task.status === "built",
  );
  const lines: string[] = [formatHeadline(record), ""];

  lines.push("Done:");
  if (done.length) {
    const shown = done.length > 8 ? done.slice(0, 6) : done;
    lines.push(...shown.map((task) => `- ${doneLine(task)}`));
    if (done.length > shown.length) lines.push(`- and ${done.length - shown.length} more: /review`);
  } else {
    lines.push("- nothing finished tonight");
  }

  lines.push("");
  lines.push("What went wrong:");
  const wrongLines = [
    ...wrong.map((task) => wentWrongLine(task)),
    ...record.whatWentWrong,
    ...notFinished.map((task) => notFinishedLine(task)),
  ];
  if (wrongLines.length) {
    lines.push(...wrongLines.map((line) => `- ${line}`));
  } else {
    lines.push("- nothing went wrong tonight");
  }

  const timeline = nightTimeline(record.events ?? []);
  if (timeline.length) {
    lines.push("");
    lines.push("The night:");
    lines.push(...timeline.map((line) => `- ${line}`));
  }

  // Every open PR of the night, not only the gate-passed ones: say how many of each.
  const openPrs = record.tasks.filter((task) => task.prUrl);
  const prsPassed = openPrs.filter((task) => task.gate === "passed").length;
  const prsNotPassed = openPrs.length - prsPassed;
  const tasksToRetry = record.tasks.filter((task) => task.status === "failed");
  const questionsWaiting = record.pendingQuestions ?? [];
  if (openPrs.length || tasksToRetry.length || questionsWaiting.length) {
    lines.push("");
    lines.push("Needs you today:");
    if (openPrs.length) {
      lines.push(`- ${plural(openPrs.length, "PR")} open tonight: ${prsPassed} passed SonarQube, ${prsNotPassed} did not: /review`);
    }
    if (tasksToRetry.length) lines.push(`- ${plural(tasksToRetry.length, "task")} to retry: ${tasksToRetry.map((t) => `/retry ${t.id}`).join(", ")}`);
    for (const question of questionsWaiting) lines.push(`- waiting on you: ${oneLine(question, 100)}`);
  }

  lines.push("");
  lines.push(
    `Numbers: ${plural(record.counts.tasks, "task")}, ${plural(record.counts.tirionRuns, "Tirion run")}, ${plural(record.counts.resumes, "resume")}, ` +
      `${plural(record.counts.fallbacks, "fallback")}, ${plural(record.counts.crashes, "crash", "crashes")}, ${plural(record.counts.prsWaitingReview, "PR", "PRs")} waiting for review.`,
  );
  lines.push("");
  lines.push(closingLine ?? pickDefaultClosingLine(record));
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
  if (!isLlmAvailable(options.llmProvider)) return pickDefaultClosingLine(record);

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

  const summary = `Tonight: ${plural(record.counts.tasks, "task")}, ${plural(record.counts.tirionRuns, "Tirion run")}, ` +
    `${plural(record.counts.resumes, "resume")}, ${plural(record.counts.fallbacks, "Gemini fallback")}, ${plural(record.counts.crashes, "crash", "crashes")}.`;

  const result = await runLlmAgent({
    agent: reporterAgent,
    input: summary,
    provider: options.llmProvider,
    logName: "reporter",
    log: options.log?.log ? options.log.log.bind(options.log) : undefined,
  });
  if (!result) return pickDefaultClosingLine(record);

  const text = (typeof result.content === "string" ? result.content : String(result.content ?? "")).trim();
  if (!text || !isGroundedInRecord(text, record)) {
    await options.log?.log("reporter", "model text had an unverified number or link; using the deterministic closing line");
    return pickDefaultClosingLine(record);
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
