import {
  callLine,
  classifyCall,
  createMcpServers,
  createPermissionPolicy,
  describeCall,
  fileCredentialStore,
  registryFromConfig,
  createToolRegistry,
  resolveAuxiliaryModel,
  type AppPaths,
  type Config,
  type LoadedConfig,
  type McpServers,
  type ModelMessage,
  type PermissionPolicy,
  type PermissionPolicyInput,
  type ToolRegistry,
} from "@wraith-ai/core";
import { loadCapabilities } from "../capabilities";
import { loadHostConfig } from "../host-config";
import { mcpAuthStore } from "../oauth-store";
import { trustBoundary } from "../prompt";
import {
  dropEmptyScratchpad,
  sessionRoots,
  touchScratchpad,
  type SessionRoots,
} from "../roots";
import { openSessionStore } from "../store";
import { describeSearch, toolSources, webToolOptions } from "../tool-options";
import { mcpEnv, providerEnv, type Scope } from "../trust";

/**
 * Lists the tools the model sees under the current configuration, and what the
 * policy says about each.
 *
 * `tools call` runs one for real, with no approval prompt: a call the policy
 * wants to ask about is refused, and the output says so.
 */

export interface ToolsOptions extends Scope {
  yolo: boolean;
  /** Ask the classifier what it would say, and run nothing. */
  explain?: boolean;
  /** Whose conversation to judge the call against. */
  sessionId?: string;
}

interface Assembled {
  registry: ToolRegistry;
  policy: PermissionPolicy;
  permissions: PermissionPolicyInput;
  config: Config;
  paths: AppPaths;
  loaded: LoadedConfig;
  /** What `--session` opened outside the workspace; absent without one. */
  outside?: SessionRoots;
  /** Connected before the listing, closed after it. Absent when none is configured. */
  mcp?: McpServers;
}

async function assemble(options: ToolsOptions): Promise<Assembled> {
  const loaded = loadHostConfig({ cwd: options.cwd, project: options.project });
  const { config, paths } = loaded;
  const permissions: PermissionPolicyInput = options.yolo
    ? { mode: "yolo", rules: [] }
    : config.permissions;
  // With `--session`, a call lands where that session's own would.
  const outside =
    options.sessionId === undefined ? undefined : sessionRoots(config, paths, options.sessionId);
  const roots = outside?.roots ?? [];
  const policy = createPermissionPolicy(permissions, { cwd: options.cwd, roots });

  // Waited for here, unlike in a chat: a listing is what somebody asked for.
  const mcp =
    Object.keys(config.mcpServers).length === 0
      ? undefined
      : createMcpServers(config.mcpServers, {
          cwd: options.cwd,
          env: mcpEnv(loaded),
          jobDir: paths.cacheDir,
          auth: mcpAuthStore(paths),
        });
  await mcp?.settled();

  const registry = await createToolRegistry({
    sources: [...(await toolSources(config, paths, webToolOptions(loaded))), ...(mcp === undefined ? [] : [mcp.toolSource()])],
    cwd: options.cwd,
    roots,
    ...(outside?.resultsDir === undefined ? {} : { resultsDir: outside.resultsDir }),
    policy,
    ...(config.tools.allow === undefined ? {} : { allow: config.tools.allow }),
    deny: config.tools.deny,
  });

  return {
    registry,
    policy,
    permissions,
    config,
    paths,
    loaded,
    ...(outside === undefined ? {} : { outside }),
    ...(mcp === undefined ? {} : { mcp }),
  };
}

export async function toolsList(options: ToolsOptions): Promise<string> {
  const assembled = await assemble(options);
  try {
    return listing(options, assembled);
  } finally {
    await assembled.mcp?.close();
  }
}

function listing(options: ToolsOptions, { registry, policy, permissions, config, loaded, mcp }: Assembled): string {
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

  // Neither setting is in the table above, and both change what it means.
  lines.push(`workspace writes: ${permissions.workspaceWrites ?? "ask"}`);
  const classifier = config.permissions.classifier;
  lines.push(
    classifier.enabled
      ? `classifier: on, model ${classifier.model}, decides ${classifier.decides.join(", ")}`
      : `classifier: off (would decide ${classifier.decides.join(", ")} — enable it in config or pass --auto to run)`,
  );
  // Where a query goes is not in the table either, and it leaves the machine.
  lines.push(`web search: ${describeSearch(loaded)}`);

  if (permissions.rules.length === 0) {
    lines.push("rules: (none)");
  } else {
    lines.push("rules:");
    for (const rule of permissions.rules) {
      const parts = [
        rule.tool === undefined ? "" : `tool=${rule.tool}`,
        rule.path === undefined ? "" : `path=${rule.path}`,
        rule.command === undefined ? "" : `command=${rule.command}`,
        rule.domain === undefined ? "" : `domain=${rule.domain}`,
      ].filter((part) => part !== "");
      lines.push(`  ${rule.decision.padEnd(6)} ${parts.join(" ") || "(everything)"}`);
    }
  }

  if (mcp !== undefined) {
    lines.push("", "MCP servers — their tools reach the model through search_tools and call_tool:");
    for (const server of mcp.status()) {
      const tools = server.state === "connected" ? `, ${String(server.tools)} tools` : "";
      const error = server.error === undefined ? "" : ` — ${server.error.split("\n")[0] ?? ""}`;
      lines.push(`  ${server.name}: ${server.state}${tools}${error}`);
    }
    for (const entry of registry.onDemandEntries()) {
      const verdict = policy.decide({ toolName: entry.name, danger: entry.tool.danger, claim: {} });
      lines.push(`  ${entry.name}  ${verdict.decision}${entry.tool.parallel === true ? ", read-only" : ""}`);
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

  const assembled = await assemble(options);
  try {
    if (options.explain === true) return await explainCall(name, parsed, options, assembled);

    // As in a run: there when the tool starts, gone again if nothing was put in it.
    const scratchpad = assembled.outside?.scratchpad;
    if (scratchpad !== undefined) touchScratchpad(scratchpad);

    const outcome = await assembled.registry.execute(
      { toolCallId: "cli-1", toolName: name, input: parsed },
      { signal: new AbortController().signal, sessionId: "cli", runId: "cli" },
    );
    if (scratchpad !== undefined) dropEmptyScratchpad(scratchpad);

    if (outcome.error !== undefined) {
      return { output: `${outcome.error.code}: ${outcome.error.message}`, failed: true };
    }
    return { output: JSON.stringify(outcome.output, null, 2), failed: false };
  } finally {
    await assembled.mcp?.close();
  }
}

/**
 * What the classifier would say, without running anything.
 *
 * Without `--session` it judges the command alone. Only the transcript tells a
 * requested action from exfiltration; the output names what it was judged on.
 */
async function explainCall(
  name: string,
  input: unknown,
  options: ToolsOptions,
  assembled: Assembled,
): Promise<ToolCallResult> {
  const entry = [...assembled.registry.entries, ...assembled.registry.onDemandEntries()].find(
    (candidate) => candidate.name === name,
  );
  if (entry === undefined) {
    return { output: `No tool named "${name}" is available.`, failed: true };
  }

  const { messages, source } = await transcriptFor(options, assembled);
  const classifier = assembled.config.permissions.classifier;
  const { capabilities } = await loadCapabilities(assembled.config, assembled.paths.cacheDir);
  const providers = registryFromConfig(assembled.config, {
    env: providerEnv(assembled.loaded),
    capabilities,
    credentials: fileCredentialStore(assembled.paths.userOAuthDir),
  });

  const model = await resolveAuxiliaryModel(providers, {
    ref: classifier.model,
    inheritFrom: assembled.config.defaultModel ?? "",
  });

  const parsedInput = entry.tool.parseInput(input);
  const outcome = await classifyCall(
    {
      request: {
        approvalId: "cli-1",
        toolCallId: "cli-1",
        toolName: entry.name,
        input: parsedInput,
        danger: entry.tool.danger,
        claim: entry.tool.resources(parsedInput),
        summary: callLine(entry.name, describeCall(entry.tool, parsedInput) ?? ""),
      },
      messages,
    },
    {
      // No session behind a one-off question, so no cache key either.
      model,
      decides: classifier.decides,
      onUnsure: classifier.onUnsure,
      environment:
        classifier.environment.trim() === ""
          ? await trustBoundary(assembled.paths, options.cwd, assembled.outside)
          : classifier.environment,
      blockRules: classifier.blockRules,
      allowExceptions: classifier.allowExceptions,
    },
  );

  const decides = classifier.decides.includes(entry.tool.danger);
  const lines = [
    `tool:      ${entry.name} (${entry.tool.danger})`,
    `model:     ${model.providerName}:${model.modelId}`,
    `judged on: ${source}`,
    "",
    `verdict:   ${outcome.decision}${"stage" in outcome ? ` (stage ${String(outcome.stage)})` : ""}`,
    `reason:    ${outcome.reason}`,
  ];

  if (!decides) {
    lines.push(
      "",
      `note:      "decides" does not list ${entry.tool.danger}, so in a real run this`,
      "           call would go to a human whatever the verdict above says.",
    );
  }

  return { output: lines.join("\n"), failed: false };
}

interface Transcript {
  messages: readonly ModelMessage[];
  /** What the verdict was judged against, in words a person can weigh. */
  source: string;
}

async function transcriptFor(options: ToolsOptions, assembled: Assembled): Promise<Transcript> {
  if (options.sessionId === undefined) {
    return {
      messages: [],
      source: "nothing — no conversation given, so this judges the command alone. "
        + "Pass --session <id> for a verdict like the one a run would get.",
    };
  }

  const store = openSessionStore(assembled.config, assembled.paths);
  const session = await store.get(options.sessionId);
  if (session === null) {
    return {
      messages: [],
      source: `nothing — no session "${options.sessionId}" in this project`,
    };
  }

  return {
    messages: session.messages,
    source: `session ${session.id}, ${String(session.messages.length)} messages`,
  };
}
