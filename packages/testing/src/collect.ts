import type { AgentEvent, AgentEventType } from "@wraith-ai/core";

/**
 * Drains an event stream into something assertable.
 *
 * Tests compare the *sequence of event types* plus a few chosen fields, never
 * whole objects — otherwise every cosmetic change to an event breaks the suite.
 */

export interface Collected<TResult> {
  events: AgentEvent[];
  types: AgentEventType[];
  result: TResult;
}

export async function collect<TResult>(
  stream: AsyncGenerator<AgentEvent, TResult>,
): Promise<Collected<TResult>> {
  const events: AgentEvent[] = [];

  let next = await stream.next();
  while (!next.done) {
    events.push(next.value);
    next = await stream.next();
  }

  return { events, types: events.map((event) => event.type), result: next.value };
}

/** Every event of one type, narrowed. */
export function eventsOfType<TType extends AgentEventType>(
  events: readonly AgentEvent[],
  type: TType,
): Extract<AgentEvent, { type: TType }>[] {
  return events.filter((event): event is Extract<AgentEvent, { type: TType }> => event.type === type);
}
