import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { parseList } from "../../orchestrator/adapters.ts";
import { computeTaskId, intake, matchRepoName, PyPendingClarificationStore } from "../../orchestrator/agents.ts";
import { createHandler } from "../../orchestrator/telegram.ts";
import type { NightControl } from "../../orchestrator/telegram.ts";
import { newNightState } from "../../orchestrator/night.ts";
import { makeCrew } from "./helpers.ts";

class ScriptedFakeProvider implements ModelProvider {
  readonly id: string;
  readonly supports = ["text"] as const;
  private handler: (request: ModelRequest) => ModelResponse;

  constructor(id = "google:gemini-3.5-flash", handler: (request: ModelRequest) => ModelResponse) {
    this.id = id;
    this.handler = handler;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.handler(request);
  }
}

describe("Section A & B: LLM setup and Intake agent", () => {
  it("fuzzy repo matching handles case, dashes, underscores, and small typos", () => {
    const repos = ["RAG_Chatbot", "college-eateries", "portfolio", "LatestPersonalPortfolio"];
    expect(matchRepoName("rag chatbot", repos)).toBe("RAG_Chatbot");
    expect(matchRepoName("RAG_CHATBOT", repos)).toBe("RAG_Chatbot");
    expect(matchRepoName("college eateries", repos)).toBe("college-eateries");
    expect(matchRepoName("college_eateries", repos)).toBe("college-eateries");
    expect(matchRepoName("portfliu", repos)).toBe("portfolio");
    expect(matchRepoName("unknown_xyz", repos)).toBeNull();
  });

  it("stable task ID computation is consistent and matches sha256 hash", () => {
    const id1 = computeTaskId("RAG_Chatbot", "add a README", "2026-12-21");
    const id2 = computeTaskId("rag_chatbot", "add a readme", "2026-12-21");
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[0-9a-f]{8}$/);
  });

  it("Intake agent with fake provider turns a free-form list into queued tasks with fuzzy match", async () => {
    const fakeProvider = new ScriptedFakeProvider("google:gemini-3.5-flash", (req) => {
      const isToolTurn = req.messages.some((m) => m.role === "tool");
      if (!isToolTurn) {
        return {
          text: "",
          content: "",
          toolCalls: [{ id: "call_1", name: "match_repo", args: { name: "rag chatbot" } }],
          finishReason: "tool_calls",
        };
      }
      return {
        text: JSON.stringify({
          tasks: [{ repo: "RAG_Chatbot", title: "Add setup instructions to README", details: "Add setup instructions to README" }],
          questions: [],
        }),
        content: JSON.stringify({
          tasks: [{ repo: "RAG_Chatbot", title: "Add setup instructions to README", details: "Add setup instructions to README" }],
          questions: [],
        }),
        toolCalls: [],
        finishReason: "stop",
      };
    });

    const crew = makeCrew({
      allowedRepos: ["RAG_Chatbot", "college-eateries"],
      llmProvider: fakeProvider,
    });

    const result = await intake(crew.deps, "Can you add setup instructions to README in rag chatbot?");
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0].repo).toBe("RAG_Chatbot");
    expect(result.tasks[0].title).toBe("Add setup instructions to README");
    expect(crew.logText()).toContain("parsed 1 task(s): 1 new");
  });

  it("asks a clarifying question when an item is ambiguous and answers it on the next message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightlist-intake-test-"));
    const dataDir = join(dir, "data");
    const reposFile = join(dir, "repos.yaml");
    writeFileSync(reposFile, "repos:\n  - name: portfolio\n    github: me/portfolio\n  - name: LatestPersonalPortfolio\n    github: me/LatestPersonalPortfolio\n");

    const fakeProvider = new ScriptedFakeProvider("google:gemini-3.5-flash", () => ({
      text: JSON.stringify({
        tasks: [],
        questions: ["by 'the portfolio' do you mean portfolio or LatestPersonalPortfolio?"],
      }),
      content: JSON.stringify({
        tasks: [],
        questions: ["by 'the portfolio' do you mean portfolio or LatestPersonalPortfolio?"],
      }),
      toolCalls: [],
      finishReason: "stop",
    }));

    const crew = makeCrew({
      dataDir,
      allowedRepos: ["portfolio", "LatestPersonalPortfolio"],
      llmProvider: fakeProvider,
    });
    crew.deps.parse = (text) => parseList(text, { reposFile });

    const night: NightControl = {
      state: newNightState(),
      startsAt: "22:00",
      start: () => true,
    };

    const handle = createHandler({ crew: crew.deps, night });

    const reply1 = await handle("update the portfolio");
    expect(reply1).toBe("One question: by 'the portfolio' do you mean portfolio or LatestPersonalPortfolio?");

    const pendingStore = new PyPendingClarificationStore(join(dataDir, "state", "pending_clarification.json"));
    const pending = await pendingStore.get();
    expect(pending?.question).toBe("by 'the portfolio' do you mean portfolio or LatestPersonalPortfolio?");

    const queueCheck = await handle("/queue");
    expect(queueCheck).toContain("Pending question: by 'the portfolio' do you mean portfolio or LatestPersonalPortfolio?");

    // Second turn: user answers the question
    const fakeProvider2 = new ScriptedFakeProvider("google:gemini-3.5-flash", () => ({
      text: JSON.stringify({
        tasks: [{ repo: "LatestPersonalPortfolio", title: "update the portfolio", details: "update the portfolio" }],
        questions: [],
      }),
      content: JSON.stringify({
        tasks: [{ repo: "LatestPersonalPortfolio", title: "update the portfolio", details: "update the portfolio" }],
        questions: [],
      }),
      toolCalls: [],
      finishReason: "stop",
    }));
    crew.deps.llmProvider = fakeProvider2;

    const reply2 = await handle("LatestPersonalPortfolio");
    expect(reply2).toContain("Got 1 task for tonight:");
    expect(reply2).toContain("LatestPersonalPortfolio");
    expect(await pendingStore.get()).toBeNull();
  });

  it("falls back to rule-based parser and logs when the LLM model is unavailable or throws", async () => {
    // repos.yaml must live inside the project folder (pathguard.resolve_within checks it against
    // the current working directory), so it gets its own unique folder under data/ (git-ignored).
    const reposRoot = join(process.cwd(), "data");
    mkdirSync(reposRoot, { recursive: true });
    const dir = mkdtempSync(join(reposRoot, "nightlist-fallback-test-"));
    try {
      const reposFile = join(dir, "repos.yaml");
      writeFileSync(reposFile, "repos:\n  - name: RAG_Chatbot\n    github: me/RAG_Chatbot\n");

      const failingProvider = new ScriptedFakeProvider("google:gemini-3.5-flash", () => {
        throw new Error("API key invalid or network down");
      });

      const crew = makeCrew({
        allowedRepos: ["RAG_Chatbot"],
        llmProvider: failingProvider,
      });
      crew.deps.parse = (text) => parseList(text, { reposFile });

      const result = await intake(crew.deps, "tonight:\n1. RAG_Chatbot: fix search bug");
      expect(result.tasks).toHaveLength(1);
      expect(result.tasks[0].repo).toBe("RAG_Chatbot");
      expect(crew.logText()).toContain("llm: unavailable, using the rule-based intake");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
