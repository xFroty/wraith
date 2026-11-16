/**
 * The network tools, and the two directories outside the workspace that go with
 * them.
 *
 * Nothing leaves the machine until a host adds `webToolSource()`, and nothing
 * outside `cwd` can be read or written until a host opens it. They are in one
 * file because the second serves the first: a page too big to return is saved
 * to a file, and a file the model cannot read back is a file nobody saved.
 *
 *   results  — beside the session's log, read-only. The log names these files,
 *              so they have to last as long as it does.
 *   scratch  — in the system temp directory, writable. Clones, downloads and
 *              throwaway scripts that must not land in the project.
 *
 * Run it with:  bun run examples/web-and-roots.ts "what is new in the latest Bun release?"
 */

import { mkdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  SERVICE_KEY_ENV,
  TOOL_POLICY_GUIDANCE,
  builtinToolSource,
  composeSystemPrompt,
  createAgent,
  createFileSessionStore,
  createPermissionPolicy,
  createToolRegistry,
  environmentBlock,
  hostOf,
  loadConfig,
  registryFromConfig,
  run,
  sessionSideDir,
  toPosix,
  webToolSource,
  type AgentEvent,
  type ApprovalHandler,
  type ExtraRoot,
  type PermissionRule,
} from "@wraith-ai/core";

/** Your application's name: the directory in temp is yours, not `wraith`'s. */
const APP = "my-agent";

export interface Outside {
  /** For the policy *and* the registry. One list, so the two cannot disagree. */
  roots: ExtraRoot[];
  resultsDir: string;
  scratch: string;
}

/**
 * What one session may use outside the workspace.
 *
 * Per session, like the model: a new conversation is a new log, new results
 * and a new scratch directory.
 */
export function outsideFor(sessionsDir: string, sessionId: string, temp = tmpdir()): Outside {
  // `sessionSideDir` is where the file store keeps what belongs to a session,
  // and what `store.delete(id)` removes with the log.
  const resultsDir = join(sessionSideDir(sessionsDir, sessionId), "tool-results");
  const scratch = join(temp, APP, sessionId, "scratch");

  // Git Bash mounts the temp directory at `/tmp`, so `pwd` there prints no
  // drive letter, and the model sends back what `pwd` printed. `/c/Users/…` the
  // core translates by itself; this one spelling it has to be told. The tools
  // are told, not the model: named in the prompt, the alias ends up inside
  // `python -c` or `node -e`, where nothing translates it.
  const scratchAlias =
    process.platform === "win32" ? `/tmp/${toPosix(relative(temp, scratch))}` : undefined;

  return {
    resultsDir,
    scratch,
    roots: [
      // Read-only, and that holds in `yolo` too: the log refers to these files.
      { path: resultsDir, access: "read" },
      // Writable without a question: it is ours, and asking about every
      // temporary file is a question nobody answers with anything but yes.
      {
        path: scratch,
        access: "write",
        ...(scratchAlias === undefined ? {} : { alias: scratchAlias }),
      },
    ],
  };
}

/**
 * Stands in for a person: reads and network calls pass, the rest is refused.
 *
 * `claim.url` is what the tool says it will contact, and `hostOf` reads the
 * host out of it the way a `domain` rule does — `https://docs.rs@evil.com/` is
 * `evil.com`. Show that, never the address as text, when your own prompt offers
 * "always allow this site".
 */
const approve: ApprovalHandler = async (request) => {
  const host = request.claim.url === undefined ? undefined : hostOf(request.claim.url);
  process.stderr.write(`\n? ${request.summary}${host === undefined ? "" : ` (host: ${host})`}\n`);

  return request.danger === "network"
    ? { decision: "approved", reason: "this example lets the web tools through" }
    : { decision: "denied", reason: "this example approves nothing that writes or runs" };
};

export async function main(prompt: string): Promise<void> {
  const cwd = process.cwd();
  const loaded = loadConfig({ cwd, project: "trusted" });
  const { config, paths } = loaded;

  // A store on disk, because a saved result is only worth having while the
  // tool result that names it can still be read.
  const sessionsDir = config.session.dir ?? paths.projectSessionsDir;
  const store = createFileSessionStore({ dir: sessionsDir });
  const session = await store.create({ meta: { source: "example" } });

  const providers = registryFromConfig(config, { env: (variable) => process.env[variable] });
  const model = await providers.resolve(config.defaultModel);

  const outside = outsideFor(sessionsDir, session.id);
  // The core makes no directory. `bash` started in one that is not there
  // fails, so it has to exist before the first tool runs.
  mkdirSync(outside.scratch, { recursive: true });

  // A rule can name a host. Added to the config's rules, never put in their
  // place. This one is for fetching only: `web_search` claims no address, so
  // no `domain` rule opens it — that takes a rule for the tool.
  const docs: PermissionRule = { tool: "web_fetch", domain: "*.python.org", decision: "allow" };
  const policy = createPermissionPolicy(
    { ...config.permissions, rules: [...config.permissions.rules, docs] },
    { cwd, roots: outside.roots },
  );

  // The core reads no environment, so the order is written here: the variable
  // first, then the key `loadConfig` found in the credentials file. With
  // neither, search still works, on Exa's free quota per address.
  const exaApiKey = process.env[SERVICE_KEY_ENV.exa] ?? loaded.serviceKeys.exa;

  const tools = await createToolRegistry({
    sources: [
      builtinToolSource(),
      // Its own source on purpose: leave this line out and nothing is sent to
      // anybody. `search: false` keeps `web_fetch` alone; a function of your
      // own replaces Exa, and is how a test runs without a network.
      webToolSource({
        ...(exaApiKey === undefined ? {} : { exaApiKey }),
        // What the "free quota ran out" message tells *your* user to do.
        exaKeyHint: `set ${SERVICE_KEY_ENV.exa}`,
      }),
    ],
    cwd,
    // The same list the policy got. Leave either out and the call is refused,
    // by the policy or by the tool — the safe way for the two to disagree.
    roots: outside.roots,
    // Without this a page over 50 KB is cut, and bash output over 64 KB too.
    // It has to lie inside `cwd` or a root, or the registry refuses to build.
    resultsDir: outside.resultsDir,
    policy,
    approval: approve,
    deny: config.tools.deny,
  });

  const agent = createAgent({
    model,
    tools,
    maxSteps: config.limits.maxSteps,
    // The only way the model learns the directory exists. A relative path
    // always means the workspace, so a root is reached by its absolute path —
    // from here, or from a tool result that names a saved file. The lines that
    // name the session go last, after the facts every session shares.
    system: composeSystemPrompt(
      await environmentBlock({
        cwd,
        paths,
        model: model.modelId,
        session: [
          `Scratch directory: ${toPosix(outside.scratch)}`,
          "Put temporary files there, not in the project. The file tools read and write in it without asking.",
        ],
      }),
      TOOL_POLICY_GUIDANCE,
    ),
  });

  try {
    for await (const event of run(agent, { session, prompt })) {
      render(event);
      // The stored tool result keeps the path of a saved page, and the page lies
      // beside this log — so a resumed session can still read it.
      if (event.type === "record") await store.append(session.id, [event.record]);
    }
    process.stderr.write(`\nsession ${session.id}\n`);
  } finally {
    await tools.close();
    dropIfEmpty(outside.scratch);
  }
}

/**
 * Takes an unused scratch directory away again; anything in it keeps it.
 *
 * What is left is yours to clean up, and nothing else will: Windows never
 * empties its temp directory. Ours removes a session's after a week unused.
 */
function dropIfEmpty(scratch: string): void {
  try {
    rmdirSync(scratch);
    rmdirSync(dirname(scratch));
  } catch {
    // Not empty.
  }
}

/** A result that went to a file says where, in the same field for every tool. */
function savedPath(output: unknown): string | undefined {
  if (typeof output !== "object" || output === null || !("outputPath" in output)) return undefined;
  return typeof output.outputPath === "string" ? output.outputPath : undefined;
}

function render(event: AgentEvent): void {
  switch (event.type) {
    case "text-delta":
      process.stdout.write(event.text);
      break;
    case "tool-call":
      process.stderr.write(`\n→ ${event.toolName}\n`);
      break;
    case "tool-result": {
      const saved = savedPath(event.output);
      if (saved !== undefined) process.stderr.write(`  full result saved at ${saved}\n`);
      break;
    }
    case "tool-error":
      process.stderr.write(`✗ ${event.toolName}: ${event.error.message}\n`);
      break;
    default:
      break;
  }
}

if (import.meta.main) {
  await main(process.argv[2] ?? "what is new in the latest Bun release?");
}
