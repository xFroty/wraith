/**
 * A status bar built from nothing but the event stream.
 *
 * This is the test §M6.5 sets for the seam: a consumer outside this repository
 * has to be able to show what a run costs and how full the context is, without
 * reaching for the capability catalog, without a token counter of its own, and
 * without dividing anything by anything. If the example below had to compute a
 * threshold itself, the function computing it would be in the wrong package —
 * which is exactly the verdict `examples/custom-approval.ts` returned in M5.5.
 *
 * Three facts do the whole job:
 *
 *   run-start.contextLimit   the window, when the host knows it
 *   step-finish.stepUsage    what the last request weighed, and what it cost
 *   run-finish.usage         the running total, with `costSource` saying
 *                            whether that total is an invoice or a guess
 *
 * Run it with:  bun run examples/cost-and-context.ts "count the .ts files"
 */

import {
  agentForModel,
  builtinToolSource,
  contextUsage,
  createPermissionPolicy,
  createProviderRegistry,
  createSession,
  createToolRegistry,
  defaultCompactionPolicy,
  loadConfig,
  run,
  type AgentEvent,
  type Usage,
} from "@wraith-ai/core";

interface Bar {
  /** Absent until `run-start` says the host knows the window. */
  contextLimit?: number | undefined;
  lastInputTokens?: number | undefined;
  usage: Usage;
}

export async function main(prompt: string): Promise<void> {
  const cwd = process.cwd();
  const { config } = loadConfig({ cwd, project: "trusted" });

  const providers = createProviderRegistry(config, { env: (variable) => process.env[variable] });
  const model = await providers.resolve(config.defaultModel);

  const tools = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd,
    policy: createPermissionPolicy(config.permissions, { cwd }),
  });

  // Prices and the window come off the resolved model, so a host with a catalog
  // gets both without asking for either. Passing `pricing` explicitly overrides
  // them — that is the hook for a gateway whose rates the catalog cannot know.
  const agent = agentForModel(model, { tools, maxSteps: config.limits.maxSteps });
  const session = createSession(`session-${String(Date.now())}`);

  const bar: Bar = { usage: {} };
  const stream = run(agent, { session, prompt });

  let next = await stream.next();
  while (!next.done) {
    observe(bar, next.value);
    next = await stream.next();
  }

  await tools.close();
  process.stdout.write(`\n${render(bar)}\n`);
}

function observe(bar: Bar, event: AgentEvent): void {
  switch (event.type) {
    case "run-start":
      // Optional on purpose: no window means no meter, rather than a meter
      // drawn against a number somebody guessed.
      if (event.contextLimit !== undefined) bar.contextLimit = event.contextLimit;
      break;

    case "text-delta":
      process.stdout.write(event.text);
      break;

    case "step-finish":
      // `usage` is the running total and `stepUsage` is this request alone.
      // Recovering the second from a difference of two of the first is state a
      // consumer would have to keep — and two consumers would keep it
      // differently, which is why the field exists.
      bar.lastInputTokens = event.stepUsage.inputTokens;
      bar.usage = event.usage;
      break;

    case "run-finish":
      bar.usage = event.usage;
      break;

    default:
      break;
  }
}

/** The line a TUI would keep pinned to the bottom of the screen. */
export function render(bar: Bar): string {
  return [renderContext(bar), renderCost(bar.usage)].filter((part) => part !== "").join("   ");
}

function renderContext(bar: Bar): string {
  if (bar.contextLimit === undefined) return "";

  // The percentage is against the compaction threshold, not the raw window: a
  // bar reading 60% while compaction takes half the history away says there is
  // room at the exact moment there is none. One function, shared with the
  // compactor — no arithmetic here.
  const context = contextUsage(defaultCompactionPolicy, bar.contextLimit, bar.lastInputTokens);
  const filled = Math.round(context.fraction * 20);
  const bars = `${"█".repeat(filled)}${"░".repeat(20 - filled)}`;
  return `context ${bars} ${String(Math.round(context.fraction * 100))}%`;
}

function renderCost(usage: Usage): string {
  // Absent is not zero. A model whose prices nobody published costs an unknown
  // amount, and printing $0.00 for it is the one number that is certainly wrong.
  if (usage.costMicros === undefined) return "cost —";

  const dollars = (usage.costMicros / 1_000_000).toFixed(4);
  // Whether the figure is the provider's own or our arithmetic. A total mixing
  // both is reported as an estimate, so this label never overstates.
  const mark = usage.costSource === "provider" ? "" : "~";
  return `cost ${mark}$${dollars}`;
}

if (import.meta.main) {
  await main(process.argv[2] ?? "how many TypeScript files are in this project?");
}
