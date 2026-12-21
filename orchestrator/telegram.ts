// The Telegram side: an Omega gateway (long polling, per cookbook 64) that only answers the one
// allowed user, a command handler, and a notifier for the messages the night run sends on its own.
import {
  createGatewayRunner,
  createTelegramAdapter,
  createTelegramPoller,
} from "@future-agi/omega-gateway";
import { join } from "node:path";
import { PyPendingClarificationStore, formatQueue, intake } from "./agents.ts";
import type { CrewDeps } from "./agents.ts";
import type { NightState } from "./night.ts";
import { buildNightRecord, handleApprove, handleAsk, handleReview, morningReport } from "./report.ts";
import type { LogEvent, NightRecord } from "./report.ts";
import type { RunLog, Task } from "./types.ts";

const TELEGRAM_LIMIT = 4000;

export const HELP = [
  "NightList commands:",
  "- tonight: then a numbered list (1. repo: what to do) queues tasks",
  "- /queue shows the tasks and their status",
  "- /status shows what is running now",
  "- /run starts the night now (/run 2 runs only task 2 of /queue)",
  "- /retry puts failed tasks back in the queue (/retry 2 for task 2, /retry all for every failed one)",
  "- /report shows the summary so far",
  "- /approve marks this night's draft PRs whose gate passed as ready for review",
  "- /review sends each of this night's PR links",
  "- /ask <question> is answered from this night's report only",
].join("\n");

/** What the handler needs from the process that owns the night run. */
export interface NightControl {
  state: NightState;
  /** Start a night run in the background. False when one is already running. */
  start(only?: string): boolean;
  /** When the scheduled run starts, for /status ("22:00"). */
  startsAt: string;
}

export interface HandlerDeps {
  crew: CrewDeps;
  night: NightControl;
  now?: () => Date;
  /** Every event the run log has (nightlist/log.py's events.jsonl), for the morning report. */
  readEvents?: () => Promise<LogEvent[]>;
  /** Repo names in the security lane (config.ts's loadSecurityLaneRepos). */
  securityRepos?: ReadonlySet<string>;
  /** When tonight's (or last night's) run began: the report covers only what happened since. */
  since?: () => Date | null;
}

export function splitMessage(text: string, limit = TELEGRAM_LIMIT): string[] {
  const parts: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (current && current.length + line.length + 1 > limit) {
      parts.push(current);
      current = "";
    }
    current = current ? `${current}\n${line}` : line;
    while (current.length > limit) {
      parts.push(current.slice(0, limit));
      current = current.slice(limit);
    }
  }
  if (current) parts.push(current);
  return parts;
}

const isWaiting = (task: Task) => task.status !== "done" && task.status !== "failed";

function minutesSince(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
  return minutes < 1 ? "under a minute" : `${minutes} min`;
}

/** Turn one message from the operator into one reply. */
export function createHandler(deps: HandlerDeps): (text: string) => Promise<string> {
  const { crew, night } = deps;
  const now = deps.now ?? (() => new Date());

  const pendingFile = join(crew.dataDir || "data", "state", "pending_clarification.json");
  const pendingStore = new PyPendingClarificationStore(pendingFile);

  const nightRecord = async (): Promise<NightRecord> => {
    const tasks = await crew.store.list();
    const events = deps.readEvents ? await deps.readEvents() : [];
    return buildNightRecord(tasks, events, { since: deps.since?.() ?? null });
  };

  const queued = async (text: string) => {
    const pending = await pendingStore.get();
    let textToParse = text;
    if (pending) {
      textToParse = `Clarification answer for '${pending.rawText}': ${text}`;
      await pendingStore.clear();
    }

    const result = await intake(crew, textToParse);
    if (!result.tasks.length && !result.unclear.length && !result.questions?.length) return HELP;
    const questions = result.questions ?? [];

    if (questions.length > 0) {
      const question = questions[0];
      await pendingStore.set({ rawText: text, question });

      if (result.tasks.length > 0) {
        const taskSummary = result.tasks.map((t, i) => `${i + 1}. ${t.repo}: ${t.title} [${t.id}]`).join(", ");
        return `Queued ${result.tasks.length} for tonight: ${taskSummary} | One question: ${question}`;
      } else {
        return `One question: ${question}`;
      }
    }

    const lines: string[] = [];
    if (result.tasks.length > 0) {
      lines.push(`Got ${result.tasks.length} task${result.tasks.length === 1 ? "" : "s"} for tonight${result.added.length < result.tasks.length ? ` (${result.duplicates.length} already queued)` : ""}:`);
      result.tasks.forEach((task, i) => lines.push(`${i + 1}. ${task.repo}: ${task.title} [${task.id}]`));
    }
    if (result.unclear.length) {
      if (lines.length > 0) lines.push("");
      lines.push("I could not place these, please resend them as \"<repo>: <what to do>\":");
      for (const item of result.unclear) lines.push(`- ${item.text.split("\n")[0]} (${item.reason})`);
    }
    return lines.join("\n");
  };

  const status = async () => {
    const tasks = await crew.store.list();
    const waiting = tasks.filter(isWaiting).length;
    const { state } = night;
    if (!state.running) {
      return `Idle. ${waiting} task${waiting === 1 ? "" : "s"} waiting. The night run starts at ${night.startsAt}; /run starts it now.`;
    }
    const current = state.current;
    const running = current
      ? `Working on ${current.repo}: ${current.title} [${current.id}] for ${minutesSince(current.startedAt, now())}${current.step ? `, last step ${current.step}` : ""}.`
      : "Between tasks.";
    return `Night run in progress since ${state.startedAt?.toLocaleTimeString() ?? "?"}: ${state.finished} of ${state.total} finished. ${running}`;
  };

  const run = async (argument: string) => {
    if (night.state.running) return "A night run is already in progress. /status shows where it is.";
    const tasks = await crew.store.list();
    let only: string | undefined;
    if (argument) {
      const target = /^\d+$/.test(argument) ? tasks[Number(argument) - 1] : tasks.find((task) => task.id === argument);
      if (!target) return `No task ${argument}. /queue lists them.`;
      if (target.status === "done" || target.status === "failed") return `Task ${target.id} is ${target.status}; nothing to run.`;
      only = target.id;
    }
    const waiting = tasks.filter(isWaiting).length;
    if (!only && waiting === 0) return "Nothing queued to run.";
    if (!night.start(only)) return "A night run is already in progress. /status shows where it is.";
    return only ? `Starting task ${only} now.` : `Starting the night run now: ${waiting} task${waiting === 1 ? "" : "s"}.`;
  };

  const retry = async (argument: string) => {
    let ids: string[] | undefined;
    if (argument && argument.toLowerCase() !== "all") {
      const tasks = await crew.store.list();
      const target = /^\d+$/.test(argument) ? tasks[Number(argument) - 1] : tasks.find((task) => task.id === argument);
      if (!target) return `No task ${argument}. /queue lists them.`;
      if (target.status !== "failed") return `Task ${target.id} is ${target.status}, not failed; nothing to retry.`;
      ids = [target.id];
    }
    const { requeued } = await crew.store.requeue(ids);
    if (!requeued.length) return "No failed tasks to retry.";
    await crew.log.log("telegram", `requeued ${requeued.length} failed task(s): ${requeued.map((task) => task.id).join(" ")}`);
    const lines = [`Requeued ${requeued.length} task${requeued.length === 1 ? "" : "s"} (they continue from their last step):`];
    for (const task of requeued) lines.push(`- ${task.repo}: ${task.title} [${task.id}]`);
    lines.push(night.state.running ? "A night run is in progress; they wait for the next run (/run)." : "Send /run to start now.");
    return lines.join("\n");
  };

  return async (raw: string): Promise<string> => {
    const text = raw.trim();
    if (!text.startsWith("/")) return queued(text);
    const [command, ...rest] = text.split(/\s+/);
    switch (command.toLowerCase().replace(/@\w+$/, "")) {
      case "/queue": {
        const tasks = await crew.store.list();
        const formatted = formatQueue(tasks);
        const pending = await pendingStore.get();
        if (pending) {
          return `${formatted}\n\nPending question: ${pending.question}`;
        }
        return formatted;
      }
      case "/status":
        return status();
      case "/run":
        return run(rest[0] ?? "");
      case "/retry":
        return retry(rest[0] ?? "");
      case "/report":
        return morningReport(await nightRecord(), { llmProvider: crew.llmProvider, log: crew.log });
      case "/approve":
        return handleApprove({ git: crew.git, log: crew.log, record: await nightRecord() });
      case "/review":
        return handleReview(await nightRecord());
      case "/ask":
        return handleAsk(rest.join(" "), await nightRecord(), { llmProvider: crew.llmProvider, log: crew.log });
      default:
        return HELP;
    }
  };
}

export interface BotOptions {
  token: string;
  allowedUserId: string;
  handler: (text: string) => Promise<string>;
  log: RunLog;
  /** Injected for tests; defaults to global fetch. */
  fetch?: typeof fetch;
  timeoutSec?: number;
  errorBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Bot {
  /** Check the token and start long polling. False when Telegram rejects the token. */
  start(): Promise<boolean>;
  stop(): void;
}

/** The gateway: long polling, one allowed DM user, everyone else ignored. */
export function createBot(options: BotOptions): Bot {
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ text }: { text: string }) => options.handler(text) },
    authorize: (source: { userId: string; chatType: string }) => source.userId === options.allowedUserId && source.chatType === "dm",
    onEvent: (event: { kind: string; source: { userId: string } }) => {
      // Never log what a stranger wrote; the id is enough.
      if (event.kind === "denied") void options.log.log("telegram", `ignored a message from user ${event.source.userId}`);
      if (event.kind === "error") void options.log.log("telegram", `turn failed: ${(event as unknown as { error: string }).error}`);
    },
  });
  const poller = createTelegramPoller({
    botToken: options.token,
    runner,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutSec !== undefined ? { timeoutSec: options.timeoutSec } : {}),
    ...(options.errorBackoffMs !== undefined ? { errorBackoffMs: options.errorBackoffMs } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    onDispatchError: (_event: unknown, error: unknown) => {
      void options.log.log("telegram", `could not answer a message: ${String(error).replace(options.token, "<token>")}`);
    },
  });
  return { start: () => poller.start(), stop: () => poller.stop() };
}

/** Sends plain text messages to the operator (night start, task results, the report). */
export function createNotifier(token: string, userId: string, fetchImpl?: typeof fetch): (text: string) => Promise<void> {
  const adapter = createTelegramAdapter({ botToken: token, format: "plain", ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  return async (text: string) => {
    for (const part of splitMessage(text)) {
      const result = await adapter.send(userId, part);
      if (!result.success) throw new Error(`telegram refused the message: ${result.error ?? "unknown error"}`);
    }
  };
}
