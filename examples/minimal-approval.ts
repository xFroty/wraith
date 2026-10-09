/**
 * Letting a model vet tool calls — the whole thing.
 *
 * Two lines do it: build the classifier, hand it to the registry as `approval`.
 * Everything else below is the ordinary setup any agent needs. If you are using
 * the CLI rather than the library, even those two lines are a config flag:
 *
 *   { "permissions": { "classifier": { "enabled": true } } }        # or --auto
 *
 * `examples/custom-approval.ts` is the same idea with the knobs turned: a chain,
 * a handler of your own, a cheaper model for the judge.
 *
 * Run it with:  bun run examples/minimal-approval.ts "delete the build output"
 */

import {
  agentForModel,
  builtinToolSource,
  createClassifierApproval,
  createPermissionPolicy,
  createProviderRegistry,
  createSession,
  createToolRegistry,
  loadConfig,
  run,
  type AgentEvent,
} from "@wraith-ai/core";

export async function main(prompt: string): Promise<void> {
  const cwd = process.cwd();
  const { config } = loadConfig({ cwd, project: "trusted" });

  const providers = createProviderRegistry(config, { env: (variable) => process.env[variable] });
  const model = await providers.resolve(config.defaultModel);

  // 1. The judge. `model` is the only required option — everything else
  //    (which danger levels it may settle, what a timeout means, when to give
  //    up and ask a person) already has a sensible default.
  const judge = createClassifierApproval({ model: model.model });

  const tools = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd,
    policy: createPermissionPolicy(config.permissions, { cwd }),
    // 2. It answers the questions the policy would otherwise put to a human.
    //    It cannot widen what is permitted: a call the policy denies is settled
    //    before this is consulted, and a call it will not approve simply does
    //    not run.
    approval: judge,
  });

  const agent = agentForModel(model, { tools, maxSteps: config.limits.maxSteps });
  const session = createSession(`session-${String(Date.now())}`);

  const stream = run(agent, { session, prompt });
  let next = await stream.next();
  while (!next.done) {
    render(next.value);
    next = await stream.next();
  }

  await tools.close();
}

function render(event: AgentEvent): void {
  switch (event.type) {
    case "text-delta":
      process.stdout.write(event.text);
      break;
    // Who decided and why. Print it: an approval nobody can audit afterwards is
    // the reason to distrust the whole arrangement.
    case "tool-approval-resolved":
      process.stdout.write(
        `\n[${event.decision} by ${event.decidedBy}${event.reason === undefined ? "" : `: ${event.reason}`}]\n`,
      );
      break;
    case "tool-error":
      process.stdout.write(`\n✗ ${event.toolName}: ${event.error.message}\n`);
      break;
    default:
      break;
  }
}

if (import.meta.main) {
  await main(process.argv[2] ?? "list the files in this directory");
}
