import {
  builtinToolSource,
  createPermissionPolicy,
  createToolRegistry,
  loadConfig,
  type PermissionPolicy,
  type PermissionPolicyConfig,
  type ToolRegistry,
} from "@wraith-ai/core";

/**
 * Two questions this answers that nothing else can: which tools does the model
 * actually see with my configuration, and what would the policy say about them.
 *
 * `tools call` runs one for real. It has no approval prompt — that arrives with
 * the run command in M5 — so a call the policy wants to ask about is refused
 * here, and says so.
 */

export interface ToolsOptions {
  cwd: string;
  yolo: boolean;
}

interface Assembled {
  registry: ToolRegistry;
  policy: PermissionPolicy;
  permissions: PermissionPolicyConfig;
}

async function assemble(options: ToolsOptions): Promise<Assembled> {
  const { config } = loadConfig();
  const permissions: PermissionPolicyConfig = options.yolo
    ? { mode: "yolo", rules: [] }
    : config.permissions;
  const policy = createPermissionPolicy(permissions, { cwd: options.cwd });

  const registry = await createToolRegistry({
    sources: [
      builtinToolSource(
        config.tools.bashPath === undefined ? {} : { bashPath: config.tools.bashPath },
      ),
    ],
    cwd: options.cwd,
    policy,
    ...(config.tools.allow === undefined ? {} : { allow: config.tools.allow }),
    deny: config.tools.deny,
    timeoutMs: config.limits.toolTimeoutMs,
  });

  return { registry, policy, permissions };
}

export async function toolsList(options: ToolsOptions): Promise<string> {
  const { registry, policy, permissions } = await assemble(options);

  const lines = [`workspace: ${options.cwd}`, "", "  tool         danger    default  source"];
  for (const entry of registry.entries) {
    const verdict = policy.decide({
      toolName: entry.name,
      danger: entry.tool.danger,
      claim: {},
    });
    lines.push(
      `  ${entry.name.padEnd(12)} ${entry.tool.danger.padEnd(9)} ${verdict.decision.padEnd(8)} ${entry.sourceId}`,
    );
  }

  lines.push("", `permission mode: ${permissions.mode}${options.yolo ? "  (--yolo)" : ""}`);
  if (permissions.rules.length === 0) {
    lines.push("rules: (none)");
  } else {
    lines.push("rules:");
    for (const rule of permissions.rules) {
      const parts = [
        rule.tool === undefined ? "" : `tool=${rule.tool}`,
        rule.path === undefined ? "" : `path=${rule.path}`,
        rule.command === undefined ? "" : `command=${rule.command}`,
      ].filter((part) => part !== "");
      lines.push(`  ${rule.decision.padEnd(6)} ${parts.join(" ") || "(everything)"}`);
    }
  }

  lines.push("", "the default column is what the policy says for a call claiming no resources");
  return lines.join("\n");
}

export interface ToolCallResult {
  output: string;
  failed: boolean;
}

export async function toolsCall(
  name: string | undefined,
  input: string | undefined,
  options: ToolsOptions,
): Promise<ToolCallResult> {
  if (name === undefined) {
    return { output: "Usage: tools call <name> [json-input]", failed: true };
  }

  let parsed: unknown = {};
  if (input !== undefined) {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      return { output: `Input is not valid JSON: ${String(error)}`, failed: true };
    }
  }

  const { registry } = await assemble(options);
  const outcome = await registry.execute(
    { toolCallId: "cli-1", toolName: name, input: parsed },
    { signal: new AbortController().signal, sessionId: "cli", runId: "cli" },
  );

  if (outcome.error !== undefined) {
    return { output: `${outcome.error.code}: ${outcome.error.message}`, failed: true };
  }
  return { output: JSON.stringify(outcome.output, null, 2), failed: false };
}
