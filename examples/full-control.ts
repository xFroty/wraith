/**
 * Turns over bare `run()`, for a host that wants its own rhythm: an evaluation
 * harness, a scheduler, a server that keeps sessions in a database.
 *
 * This is what `createConversation` does for you, written out. Each numbered
 * rule fails silently when it is broken: the history looks right, and the
 * session behaves differently after a restart.
 *
 * Run it with:  bun run examples/full-control.ts "list the .ts files" "now count them"
 */

import {
  agentForModel,
  applyRecords,
  createFileSessionStore,
  createInbox,
  createProviderRegistry,
  loadConfig,
  run,
  type Agent,
  type InboxQueue,
  type Session,
  type SessionStore,
} from "@wraith-ai/core";

/** One run, start to end. `prompt` absent: the run starts from what waits in the inbox. */
async function turn(
  agent: Agent,
  store: SessionStore,
  session: Session,
  inbox: InboxQueue,
  prompt?: string,
): Promise<Session> {
  const stream = run(agent, prompt === undefined ? { session } : { session, prompt }, { inbox });
  let next = await stream.next();
  while (!next.done) {
    if (next.value.type === "text-delta") process.stdout.write(next.value.text);
    next = await stream.next();
  }
  const result = next.value;

  // (1) The next turn continues from what the run returned, never from a second
  // read of the log: compaction may have rewritten the history mid-run.
  const moved = { ...applyRecords(session, result.records), messages: result.messages };
  // (2) The log grows here and only here, by `records`, never by `messages`.
  // Everything the run took from the inbox is among them.
  await store.append(moved.id, result.records);
  process.stdout.write("\n");
  return moved;
}

export async function main(prompts: readonly string[]): Promise<void> {
  const { config, paths } = loadConfig({ cwd: process.cwd(), project: "trusted" });
  const providers = createProviderRegistry(config, { env: (variable) => process.env[variable] });
  const store = createFileSessionStore({ dir: config.session.dir ?? paths.projectSessionsDir });

  let session = await store.create({ meta: { source: "example" } });
  const agent = agentForModel(await providers.resolve(undefined, { cacheKey: session.id }));
  // (3) One inbox per session, created before anything that writes into it.
  const inbox = createInbox();

  // (4) One run at a time: this loop is the only place a run starts.
  for (const prompt of prompts) {
    session = await turn(agent, store, session, inbox, prompt);
    // (5) Before going idle, look again: something worth a run may have arrived
    // after the run's last look at the inbox.
    while (inbox.wakes()) session = await turn(agent, store, session, inbox);
  }

  // (6) What nobody took goes into the log anyway, or a resumed session never learns of it.
  const left = inbox.take();
  if (left.length > 0) await store.append(session.id, left);

  process.stdout.write(`session ${session.id}\n`);
}

if (import.meta.main) {
  const prompts = process.argv.slice(2);
  await main(prompts.length > 0 ? prompts : ["what is in this directory?"]);
}
