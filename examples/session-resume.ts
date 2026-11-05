/**
 * A session that survives the process, and history that survives the context
 * window.
 *
 * This file is compiled by `tsc --noEmit` together with the rest of the repo,
 * so it cannot drift away from the API without the build saying so.
 *
 * Run it with:  bun run examples/session-resume.ts "what changed in src?" [session-id]
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  agentForModel,
  applyRecords,
  builtinToolSource,
  catalogTables,
  createCompactor,
  createFileSessionStore,
  createModelsDevCapabilities,
  createPermissionPolicy,
  createProviderRegistry,
  createToolRegistry,
  loadConfig,
  resumeModel,
  run,
  type AgentEvent,
  type ApprovalDecision,
  type ApprovalRequest,
  type CapabilityStorage,
  type Session,
  type SessionStore,
} from "@wraith-ai/core";

async function approve(request: ApprovalRequest): Promise<ApprovalDecision> {
  return request.danger === "safe" ? "approved" : "denied";
}

/**
 * The core knows how to fetch and project the capability catalog but owns no
 * filesystem, so the host says where the catalog is kept between runs.
 */
function fileStorage(path: string): CapabilityStorage {
  return {
    async read() {
      try {
        return await readFile(path, "utf8");
      } catch {
        return null;
      }
    },
    async write(text) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
    },
  };
}

/** An existing session, or a fresh one — the caller should not have to care. */
async function openSession(store: SessionStore, id: string | undefined): Promise<Session> {
  if (id !== undefined) {
    const found = await store.get(id);
    if (found !== null) return found;
  }
  return store.create({ meta: { cwd: process.cwd() } });
}

export async function ask(prompt: string, sessionId?: string): Promise<string> {
  const cwd = process.cwd();
  const { config, paths } = loadConfig({ cwd, project: "trusted" });

  const store = createFileSessionStore({ dir: config.session.dir ?? paths.projectSessionsDir });
  const session = await openSession(store, sessionId);

  // Reads the stored copy only: starting up must never wait on the network.
  // Refresh it from a command of your own, or when `capabilities.isStale()`.
  const capabilities = createModelsDevCapabilities({
    storage: fileStorage(join(paths.cacheDir, "models-dev.json")),
    // By type, not name: a provider reads the table its type maps to.
    tables: catalogTables(config.providers),
  });
  await capabilities.load();

  const providers = createProviderRegistry(config, {
    env: (name) => process.env[name],
    capabilities,
  });
  // The session id doubles as the prompt-cache routing hint, which is why the
  // session is opened first: it keeps every request of one conversation on the
  // machine that already holds its cached prefix. A resumed session carries on
  // with the model and effort it last ran on; a new one has neither.
  const last = resumeModel(config, session);
  const model = await providers.resolve(last.model ?? config.defaultModel, {
    cacheKey: session.id,
    ...(last.reasoning === undefined ? {} : { reasoning: last.reasoning }),
  });

  const contextLimit = model.info?.contextLimit;

  const tools = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd,
    policy: createPermissionPolicy(config.permissions, { cwd }),
    approval: approve,
    deny: config.tools.deny,
  });

  const agent = agentForModel(model, {
    tools,
    maxSteps: config.limits.maxSteps,
    // No context limit means no compaction: missing catalog data must never
    // stop a run, it only stops us from knowing when to compact.
    ...(config.compaction.enabled && contextLimit !== undefined
      ? {
          compactor: createCompactor({
            model: model.model,
            contextLimit,
            policy: {
              keepLastTurns: config.compaction.keepLastTurns,
              bufferTokens: config.compaction.bufferTokens,
              summaryMaxTokens: config.compaction.summaryMaxTokens,
            },
          }),
        }
      : {}),
  });

  const stream = run(agent, { session, prompt });

  // `for await` would throw away the return value, and with it the records.
  let next = await stream.next();
  while (!next.done) {
    const event: AgentEvent = next.value;
    if (event.type === "text-delta") process.stdout.write(event.text);
    if (event.type === "compaction") {
      process.stdout.write(
        `\n[compacted ${String(event.droppedMessages)} messages: ` +
          `${String(event.tokensBefore)} → ${String(event.tokensAfter)} tokens]\n`,
      );
    }
    next = await stream.next();
  }

  // The run produced records; the store appends them and the in-memory session
  // moves forward the same way a reload would project it.
  const result = next.value;
  await store.append(session.id, result.records);
  const updated = applyRecords(session, result.records);

  await tools.close();
  // Cache counters are printed because prompt caching fails silently: a prompt
  // below the model's minimum is simply not cached and nobody says so, and a
  // zero here is the only sign you have.
  process.stdout.write(
    `\n\nsession ${updated.id} — ${String(updated.messages.length)} messages, ` +
      `${String(updated.usage.totalTokens ?? 0)} tokens ` +
      `(cache read ${String(updated.usage.cacheReadTokens ?? 0)}, ` +
      `written ${String(updated.usage.cacheWriteTokens ?? 0)})\n`,
  );
  return updated.id;
}

if (import.meta.main) {
  const [prompt, sessionId] = process.argv.slice(2);
  if (prompt === undefined) {
    process.stdout.write('Usage: bun run examples/session-resume.ts "<prompt>" [session-id]\n');
  } else {
    await ask(prompt, sessionId);
  }
}
