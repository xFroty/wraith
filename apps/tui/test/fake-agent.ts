import {
  createAgent,
  createConversation,
  type Conversation,
  type ConversationEvent,
  type SessionStore,
  type Subagents,
} from "@wraith-ai/core";
import {
  fixedClock,
  scriptedModel,
  sequentialIds,
  stubToolRunner,
  testModel,
  type ScriptedStep,
} from "@wraith-ai/testing";

/**
 * An agent the session's agent started, as `Subagents` hands it to a host: a
 * real conversation over a scripted model, writing to the session's own store
 * under its parent, with the events it emits tagged with its id.
 */
export interface FakeAgent {
  id: string;
  conversation: Conversation;
  subagents: Pick<Subagents, "list" | "subscribe">;
}

export async function fakeAgent(options: {
  store: SessionStore;
  parent: string;
  steps: readonly ScriptedStep[];
  id?: string;
  /** The first model call waits for it: a step under way for as long as a test needs. */
  hold?: Promise<void>;
}): Promise<FakeAgent> {
  const id = options.id ?? "agent-1";
  const scripted = scriptedModel(options.steps);
  const { hold } = options;
  if (hold !== undefined) {
    const model = scripted.model as unknown as { doStream: (...args: unknown[]) => PromiseLike<unknown> };
    const stream = model.doStream.bind(model);
    let first = true;
    model.doStream = async (...args) => {
      if (first) {
        first = false;
        await hold;
      }
      return stream(...args);
    };
  }
  const agent = createAgent({
    model: testModel(scripted.model as never, { modelId: "agent/model" }),
    tools: stubToolRunner({ names: ["probe"], output: "ok" }),
    now: fixedClock(),
    newId: sequentialIds(),
  });
  const session = await options.store.create({
    id: `${options.parent}.${id}`,
    parent: options.parent,
    meta: { source: "subagent", agent: "explore", description: "read the parser" },
  });
  const conversation = createConversation({ agent, session, store: options.store });

  const listeners = new Set<(event: { agentId: string; event: ConversationEvent }) => void>();
  let working = false;
  conversation.subscribe((event) => {
    if (event.type === "turn-start") working = true;
    if (event.type === "turn-end" || event.type === "turn-error") working = false;
    for (const listener of listeners) listener({ agentId: id, event });
  });

  return {
    id,
    conversation,
    subagents: {
      list: () => [
        { id, sessionId: session.id, agent: "explore", description: "read the parser", model: "agent/model", working },
      ],
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}
