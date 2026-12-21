// Section D of the fork-lane brief (docs/prompts/p7.md): when FORK_LANE is on, after whatever
// user tasks are already queued, set up at most FORK_LANE_MAX_REPOS new forks per night from
// forks.yaml candidates not yet forked (section A/B.1-4, nightlist/forks.py), then queue the one
// Builder task that writes their SonarQube Cloud wiring (section B.5; `agents.ts`'s
// `forkSetupStep` does the push+merge and the step 6 wait-and-queue once it runs).
//
// FORK_LANE is off by default (see nightlist/forks.py's `fork_lane_enabled`); this module mirrors
// that switch for the TypeScript side so neither half can run the lane alone.
import { FORK_SONAR_SETUP_SOURCE } from "./guardrails.ts";
import { dateKey } from "./scheduler.ts";
import type { KeyValueState } from "./scheduler.ts";
import type { CrewDeps } from "./agents.ts";
import type { ForksOps, ForkSetupResult, NewTask } from "./types.ts";

export function forkLaneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.FORK_LANE ?? "off").trim().toLowerCase() === "on";
}

export function forkLaneMaxRepos(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.FORK_LANE_MAX_REPOS ?? "").trim();
  const value = raw ? Number.parseInt(raw, 10) : 2;
  return Number.isFinite(value) && value > 0 ? value : 2;
}

/** `sonar-project.properties`, content the sonar-setup task writes verbatim (section B.5). */
export function renderSonarProperties(projectKey: string, organization: string, sources = ".", tests = "tests"): string {
  return [
    `sonar.organization=${organization}`,
    `sonar.projectKey=${projectKey}`,
    `sonar.sources=${sources}`,
    `sonar.tests=${tests}`,
    "",
  ].join("\n");
}

/** `.github/workflows/sonarqube.yml`, content the sonar-setup task writes verbatim (section B.5).
 * This is the one workflow file the fork lane may add: see `guardrails.ts`'s `isWorkflowChangeAllowed`. */
export function renderSonarWorkflow(): string {
  return [
    "name: SonarQube Cloud",
    "on:",
    "  push:",
    "    branches: [main, master]",
    "  pull_request:",
    "    types: [opened, synchronize, reopened]",
    "jobs:",
    "  sonarqube:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "        with:",
    "          fetch-depth: 0",
    "      - uses: SonarSource/sonarqube-scan-action@v4",
    "        env:",
    "          SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}",
    "",
  ].join("\n");
}

/** The fork-lane sonar-setup task for `fork` (section B.5): a Builder task, committed straight to
 * `nightlist/sonar-setup` and merged into the fork's default branch by `agents.ts`'s `forkSetupStep`
 * instead of the usual draft-PR flow (never on upstream). */
export function makeForkSonarSetupTask(
  fork: { name: string; github: string; upstream: string; sonarProjectKey: string },
  sonarOrganization: string,
): NewTask {
  const properties = renderSonarProperties(fork.sonarProjectKey, sonarOrganization);
  const workflow = renderSonarWorkflow();
  const details = [
    `Add SonarQube Cloud wiring to this fork of ${fork.upstream}, so its first scan can run.`,
    "",
    "Add exactly these two files, with exactly this content (do not change the values):",
    "",
    "`sonar-project.properties`:",
    "```",
    properties.trimEnd(),
    "```",
    "",
    "`.github/workflows/sonarqube.yml`:",
    "```",
    workflow.trimEnd(),
    "```",
    "",
    "If sonar.sources or sonar.tests above do not fit this repo's actual layout (e.g. a src/ or lib/",
    "folder, or no tests yet), adjust only those two values to match; leave organization, projectKey",
    "and the workflow file untouched. SONAR_TOKEN is already set as a secret on this fork (not",
    "upstream); never print or otherwise expose it.",
  ].join("\n");
  return {
    id: `fork-setup-${fork.name}`,
    repo: fork.name,
    title: `Fork lane: wire ${fork.name} up for SonarQube Cloud`,
    details,
    lane: "fork",
    source: FORK_SONAR_SETUP_SOURCE,
  };
}

/**
 * Set up at most `maxRepos` new forks tonight from forks.yaml candidates not yet forked (skipping
 * ones that fail the candidate rules, with a logged reason), and queue each one's sonar-setup task.
 * Idempotent: `ops.setup` is itself checkpointed (nightlist/forks.py), and the sonar-setup task's id
 * is deterministic, so calling this again (a restart, another planner tick) is always safe.
 */
export async function planForkSetups(
  maxRepos: number,
  ops: ForksOps,
  crew: Pick<CrewDeps, "store" | "log">,
  state: KeyValueState,
  now: () => Date,
): Promise<void> {
  const today = dateKey(now());
  const usedTonight = (await state.get<number>(`count.${today}`)) ?? 0;
  if (usedTonight >= maxRepos) return;

  let candidates;
  try {
    candidates = await ops.candidates();
  } catch (error) {
    await crew.log.log("planner", `fork lane: could not read forks.yaml candidates: ${(error as Error).message}`);
    return;
  }

  let remaining = maxRepos - usedTonight;
  for (const candidate of candidates) {
    if (remaining <= 0) break;
    const checked = await ops.check(candidate.upstream);
    if (!checked.ok) {
      await crew.log.log("planner", `fork lane: skipped ${candidate.upstream}: ${checked.reason ?? "failed the candidate rules"}`);
      continue;
    }
    let setup: ForkSetupResult;
    try {
      setup = await ops.setup(candidate.upstream);
    } catch (error) {
      await crew.log.log("planner", `fork lane: could not set up ${candidate.upstream}: ${(error as Error).message}`);
      continue;
    }
    if (!setup.ok || !setup.name || !setup.github || !setup.sonarProjectKey) {
      await crew.log.log("planner", `fork lane: could not set up ${candidate.upstream}: ${setup.error ?? "unknown error"}`);
      continue;
    }
    const task = makeForkSonarSetupTask(
      { name: setup.name, github: setup.github, upstream: candidate.upstream, sonarProjectKey: setup.sonarProjectKey },
      process.env.SONAR_ORGANIZATION ?? "",
    );
    const { added } = await crew.store.add([task]);
    if (added.length) {
      remaining -= 1;
      await state.set(`count.${today}`, maxRepos - remaining);
      await crew.log.log("planner", `fork lane: set up ${setup.github} from ${candidate.upstream}, queued its sonar setup task`);
    }
  }
}
