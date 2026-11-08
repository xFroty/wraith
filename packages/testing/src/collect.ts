import type { AgentEvent, AgentEventType, SessionRecordInput } from "@wraith-ai/core";

/**
 * Drains an event stream into something assertable.
 *
 * Tests compare the *sequence of event types* plus a few chosen fields, never
 * whole objects — otherwise every cosmetic change to an event breaks the suite.
 *
 * `record` events go to `records`, not to `events`: they are the journal, and a
 * test of what a run shows would otherwise list one after nearly every event.
 */

export interface Collected<TResult> {
  events: AgentEvent[];
  types: AgentEventType[];
  records: SessionRecordInput[];
  result: TResult;
}

export async function collect<TResult>(
  stream: AsyncGenerator<AgentEvent, TResult>,
): Promise<Collected<TResult>> {
  const events: AgentEvent[] = [];
  const records: SessionRecordInput[] = [];

  let next = await stream.next();
  while (!next.done) {
    if (next.value.type === "record") records.push(next.value.record);
    else events.push(next.value);
    next = await stream.next();
  }

  return { events, types: events.map((event) => event.type), records, result: next.value };
}

export function eventsOfType<TType extends AgentEventType>(
  events: readonly AgentEvent[],
  type: TType,
): Extract<AgentEvent, { type: TType }>[] {
  return events.filter((event): event is Extract<AgentEvent, { type: TType }> => event.type === type);
}
