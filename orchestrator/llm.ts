// Omega LLM provider setup and agent helper (orchestrator/llm.ts).
import { ProviderRegistry, createProviderFromModel, runAgent } from "@future-agi/omega-core";
import type { ModelProvider, RunOutput } from "@future-agi/omega-core";

export function getOmegaModel(): string {
  return process.env.OMEGA_MODEL || "google:gemini-3.5-flash";
}

export function isLlmAvailable(fakeProvider?: ModelProvider): boolean {
  return Boolean(fakeProvider || process.env.GEMINI_API_KEY);
}

export function createLlmRegistry(fakeProvider?: ModelProvider): ProviderRegistry {
  const registry = new ProviderRegistry();
  if (fakeProvider) {
    registry.register(fakeProvider);
    return registry;
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey) {
    const model = getOmegaModel();
    const provider = createProviderFromModel(model, { apiKey });
    registry.register(provider);
  }
  return registry;
}

export interface RunLlmAgentOptions {
  agent: Parameters<typeof runAgent>[0];
  input: string;
  provider?: ModelProvider;
  logName?: string;
  log?: (agent: string, message: string) => Promise<void>;
}

export async function runLlmAgent(options: RunLlmAgentOptions): Promise<RunOutput | null> {
  const { agent, input, provider, logName = "llm", log } = options;
  if (!isLlmAvailable(provider)) {
    if (log) {
      await log(logName, `llm: unavailable, using the rule-based ${logName}`);
    }
    return null;
  }
  try {
    const registry = createLlmRegistry(provider);
    const result = await runAgent(agent, input, { providers: registry });
    return result;
  } catch (error) {
    if (log) {
      await log(logName, `llm: unavailable, using the rule-based ${logName}`);
    }
    return null;
  }
}
