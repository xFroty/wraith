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
  applyRecords,
  createAgent,
  createFileSessionStore,
  createInbox,
  loadConfig,
  registryFromConfig,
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
  const input = prompt === undefined ? { session } : { session, prompt };
  const stop = new AbortController();
  let moved = session;
  try {
    for await (const event of run(agent, input, { inbox, signal: stop.signal })) {
      if (event.type === "record") {
        // (1) The log grows here and only here, a record at a time, before the
        // run goes on: a process that dies mid-turn then loses one event's worth,
        // not the turn. Everything the run took from the inbox is among them.
        await store.append(moved.id, [event.record]);
        // (2) The session moves on by the records it wrote, never by a second read
        // of the log, and never ahead of it.
        moved = applyRecords(moved, [event.record]);
      }
      if (event.type === "text-delta") process.stdout.write(event.text);
    }
  } catch (error) {
    // (3) A write that failed ends the run: what it did next would be missing
    // from the log. Leaving `for await` closes the run; the abort stops its request.
    stop.abort();
    throw error;
  }
  process.stdout.write("\n");
  return moved;
}

export async function main(prompts: readonly string[]): Promise<void> {
  const { config, paths } = loadConfig({ cwd: process.cwd(), project: "trusted" });
  const providers = registryFromConfig(config, { env: (variable) => process.env[variable] });
  const store = createFileSessionStore({ dir: config.session.dir ?? paths.projectSessionsDir });

  let session = await store.create({ meta: { source: "example" } });
  const agent = createAgent({ model: await providers.resolve() });
  // (4) One inbox per session, created before anything that writes into it.
  const inbox = createInbox();

  // (5) One run at a time: this loop is the only place a run starts.
  for (const prompt of prompts) {
    session = await turn(agent, store, session, inbox, prompt);
    // (6) Before going idle, look again: something worth a run may have arrived
    // after the run's last look at the inbox.
    while (inbox.wakes()) session = await turn(agent, store, session, inbox);
  }

  // (7) What nobody took goes into the log anyway, or a resumed session never learns of it.
  const left = inbox.take();
  if (left.length > 0) await store.append(session.id, left);

  process.stdout.write(`session ${session.id}\n`);
}

if (import.meta.main) {
  const prompts = process.argv.slice(2);
  await main(prompts.length > 0 ? prompts : ["what is in this directory?"]);
}
