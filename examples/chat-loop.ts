/**
 * Many turns on one session, in one process — what a chat is, minus the screen.
 *
 * `createConversation` runs the turns: each one continues from what the last
 * returned, its records are written once, one run at a time (rules 1 and 2).
 * What stays with the host is marked (3) to (5) below — naming, totals and the
 * permission mode — because another host may want each of them differently.
 * For the same rules written out over bare `run()`, see full-control.ts.
 *
 * Our own TUI is this file with a frame around it.
 *
 * Run it with:  bun run examples/chat-loop.ts "list the .ts files" "now count them"
 */

import {
  agentForModel,
  builtinToolSource,
  createConversation,
  createFileSessionStore,
  createPermissionPolicy,
  createProviderRegistry,
  createTitler,
  createToolRegistry,
  loadConfig,
  resolveAuxiliaryModel,
  resolvePrices,
  type Agent,
  type ApprovalRequest,
  type ApprovalResolution,
  type Config,
  type Conversation,
  type ProviderRegistry,
  type Session,
  type SessionStore,
} from "@wraith-ai/core";

interface Build {
  agent: Agent;
  /** What the model is called, for anything that resolves against `"inherit"`. */
  modelRef: string;
  /** Releases the tool registry. A second build must close the first. */
  close(): Promise<void>;
}

/**
 * Which permission mode is live. A keystroke moves it, including mid-turn — in
 * a real front end this is state, here it is one variable (rule 5).
 */
let mode: "ask" | "yolo" = "ask";

/**
 * What a `Shift+Tab` does: this line and nothing else. No rebuild, no second
 * agent, and it lands even while a tool call is waiting for an answer.
 *
 * Not called below on purpose — this example approves nothing that writes.
 */
export function cycleMode(): void {
  mode = mode === "ask" ? "yolo" : "ask";
}

/**
 * Assembling is a function, not a step.
 *
 * A chat needs a *second* agent while it is running — a `/model` command, a new
 * session — and the model, the classifier and the compactor are tied to the
 * session through `cacheKey`. Code shaped around "assemble once, on the
 * way to a renderer" has no second call to give.
 *
 * Changing the permission mode is deliberately *not* on that list: see rule (5).
 */
async function build(
  config: Config,
  providers: ProviderRegistry,
  cwd: string,
  session: Session,
  modelRef: string | undefined,
): Promise<Build> {
  // Resolved *after* the session exists: the id is the provider's routing hint,
  // and without it every request of one conversation can land somewhere that
  // has never seen its prefix.
  const model = await providers.resolve(modelRef, { cacheKey: session.id });

  // (5) Two policies, composed once, and the live one chosen per call. The
  // registry asks the policy and the handler on *every* call, so a mode read
  // late never needs another agent — and another agent would close the tool
  // registry the running turn is using. A captured boolean would.
  const configured = createPermissionPolicy(config.permissions, { cwd });
  const unchecked = createPermissionPolicy({ mode: "yolo", rules: [] }, { cwd });

  const tools = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd,
    policy: { decide: (query) => (mode === "yolo" ? unchecked : configured).decide(query) },
    approval: ask,
  });

  return {
    agent: agentForModel(model, { tools, maxSteps: config.limits.maxSteps }),
    modelRef: model.ref,
    close: () => tools.close(),
  };
}

/**
 * The seam a screen plugs into: park a promise, resolve it from a card.
 *
 * A terminal answers on stdin, a server leaves the promise pending until
 * somebody clicks, this one approves anything that only reads. Returning
 * `undefined` would mean "I am not answering" and pass the question on — never
 * use it as a polite refusal (rule 31 in USING-WRAITH.md).
 */
async function ask(request: ApprovalRequest): Promise<ApprovalResolution> {
  // Nothing here looks at the mode: `yolo` is the policy's to enforce, and a
  // handler that says yes on its behalf signs every call as a person's
  // approval. With a classifier as a third mode the handler does read it —
  // examples/approval-modes.ts.
  process.stdout.write(`\n? ${request.summary} (${request.danger})\n`);
  return request.danger === "read" || request.danger === "safe"
    ? { decision: "approved", reason: "reads only" }
    : { decision: "denied", reason: "this example approves nothing that writes" };
}

export async function main(prompts: readonly string[]): Promise<void> {
  const cwd = process.cwd();
  // Your own project. A host that runs on repositories it did not pick passes
  // "untrusted" — or asks, as examples/project-trust.ts does.
  const { config, paths } = loadConfig({ cwd, project: "trusted" });

  const providers = createProviderRegistry(config, { env: (variable) => process.env[variable] });
  const store: SessionStore = createFileSessionStore({
    dir: config.session.dir ?? paths.projectSessionsDir,
  });

  const session = await store.create({ meta: { source: "example" } });
  let assembled = await build(config, providers, cwd, session, undefined);
  const chat = createConversation({ agent: assembled.agent, session, store });
  let named = false;

  chat.subscribe((event) => {
    if (event.type === "text-delta") process.stdout.write(event.text);
    if (event.type === "turn-error") process.stdout.write(`\n${event.error.message}\n`);
  });

  try {
    for (const prompt of prompts) {
      await chat.send(prompt);

      // (3) A name for the session, written once, by a model, after the first
      // turn. Never blocking, and a failure is not a failed turn: the derived
      // name — the first line of the first prompt — is already there. Through
      // `append`, so the session the conversation holds moves on too.
      if (!named) {
        named = true;
        await nameSession(config, providers, chat, assembled.modelRef);
      }

      // (4) Totals come from the store's own projection. Adding runs up here
      // would be a second place computing the same number, and the two stop
      // agreeing the moment compaction charges a summary to the session.
      const summary = (await store.list()).find((entry) => entry.id === session.id);
      process.stdout.write(
        `\n— ${summary?.title ?? "(no title)"} · ${
          summary?.costMicros === undefined
            ? "—"
            : `$${(summary.costMicros / 1_000_000).toFixed(4)}`
        }\n\n`,
      );
    }

    // Switching models mid-session is a second build, handed over with use():
    // the history stays exactly where it is. The old build is closed by us.
    const next = await build(config, providers, cwd, session, config.defaultModel);
    chat.use(next.agent);
    await assembled.close();
    assembled = next;
  } finally {
    await chat.close();
    await assembled.close();
  }

  process.stdout.write(`session ${session.id}\n`);
}

async function nameSession(
  config: Config,
  providers: ProviderRegistry,
  chat: Conversation,
  inheritFrom: string,
): Promise<void> {
  try {
    // Its own reference and its own cache prefix: a two-hundred-token question
    // must not evict the conversation's prompt from the provider's cache.
    const model = await resolveAuxiliaryModel(providers, {
      ref: config.session.titleModel,
      inheritFrom,
      cacheKey: `title:${chat.session.id}`,
    });
    const pricing = resolvePrices(model.info);
    const titler = createTitler({
      model: model.model,
      ...(pricing === undefined ? {} : { pricing }),
    });

    const suggestion = await titler.suggest(chat.session.messages);
    if (suggestion === undefined) return;

    // Usage first and as its own record: the title is an artefact, the tokens
    // are money, and only `usage` records move the running totals. `source`
    // decides what may overwrite it later — a person's name is final.
    await chat.append([
      { type: "usage", usage: suggestion.usage },
      { type: "title", title: suggestion.title, source: "model" },
    ]);
  } catch {
    /* a session named after its first line is not a failure */
  }
}

if (import.meta.main) {
  const prompts = process.argv.slice(2);
  await main(prompts.length > 0 ? prompts : ["what is in this directory?"]);
}
