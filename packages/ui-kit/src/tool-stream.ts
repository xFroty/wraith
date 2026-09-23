import type { AgentEvent, ModelMessage } from "@wraith-ai/core";
import { formatCall, type FormatOptions, oneLine } from "./format-event";
import type { Theme } from "./theme";

/**
 * Tool calls paired with their results, and the ones that would land out of
 * order held back until their turn.
 *
 * The loop announces every call of a step while the model is still streaming,
 * and only then executes them, in groups (§5.4.2). A front end that drew
 * each event as it arrived therefore drew three questions followed by three
 * answers, with nothing saying which answer belonged to which. The information
 * was never missing — both events carry `toolCallId` — but nobody was pairing
 * them, and each front end would have had to pair them for itself.
 *
 * The rule is one sentence: a call whose place in the transcript is already
 * settled goes out immediately, and everything behind it waits. The head of the
 * queue is always settled, because nothing can be printed before it; the calls
 * behind it are not, because the head's result has to come first.
 *
 * That is what makes this work for a stream nobody can take back — stdout in
 * `wraith run`, `<Static>` in the classic frame — as well as for a frame with a
 * redrawable tail. `committed` is append-only and in order, `open` is a picture
 * of what is still in flight for whoever has somewhere to draw it.
 *
 * Results arriving out of order — reads running side by side — need no special
 * case: the longest settled prefix goes out, the rest keeps waiting. Order on
 * screen stays right; only the moment of appearing moves.
 */

export interface ToolStreamOptions extends FormatOptions {
  theme: Theme;
}

/** One call and what is known about it — the data behind the lines. */
export interface ToolGroup {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  /** True once a result or an error has arrived. */
  readonly settled: boolean;
  /** False while the call's lines are held back behind an earlier call. */
  readonly announced: boolean;
  /** True once the loop has started it — held back or not (§5.4.2). */
  readonly started: boolean;
}

export interface ToolStreamUpdate {
  /** Lines whose place is settled: append them and never look at them again. */
  readonly committed: readonly string[];
  /** Calls still waiting their turn, for a host with a live tail to redraw. */
  readonly open: readonly string[];
  /**
   * Whether the host should also render this event itself.
   *
   * One return value rather than `undefined` for "not mine": a host that has to
   * remember which events to route here and which to render itself forgets one,
   * and the loss is silent — which is the failure this module exists to stop.
   */
  readonly passthrough: boolean;
}

export interface ToolStream {
  push(event: AgentEvent): ToolStreamUpdate;
  /** Calls still waiting, unchanged by anything else on screen. */
  open(): readonly string[];
  /** The data behind `open`, for a consumer that paints something else. */
  groups(): readonly ToolGroup[];
  /**
   * Gives up on whatever is still in flight and hands back its lines, annotated.
   * For the end of a turn that ended some other way than by finishing.
   */
  flush(): readonly string[];
}

interface Entry {
  toolCallId: string;
  toolName: string;
  input: unknown;
  /** The `name(arguments)` line, kept apart so `open` can mark it as queued. */
  callLine: string;
  /** Approval and result lines, in arrival order, not yet handed over. */
  extra: string[];
  settled: boolean;
  /** Whether `callLine` has already gone out. */
  announced: boolean;
  /** Started by the loop — in a group, possibly while still held back. */
  started: boolean;
}

const NOTHING: readonly string[] = [];

export function createToolStream(options: ToolStreamOptions): ToolStream {
  const theme = options.theme;
  const queue: Entry[] = [];
  // `tool-approval-resolved` carries an `approvalId` and no `toolCallId`, so
  // the verdict can only be attached to a call by remembering the question.
  const askedFor = new Map<string, string>();

  const find = (toolCallId: string): Entry | undefined =>
    queue.find((entry) => entry.toolCallId === toolCallId);

  /** Hands over everything an entry is holding. Its lines can never move again. */
  const take = (entry: Entry, into: string[]): void => {
    if (!entry.announced) {
      into.push(entry.callLine);
      entry.announced = true;
    }
    into.push(...entry.extra);
    entry.extra = [];
  };

  /**
   * Settled calls leave from the front, and whoever is left at the front is on
   * air — so its lines go out too, rather than waiting for a result that may
   * take a minute to arrive.
   */
  const drain = (): string[] => {
    const committed: string[] = [];
    while (queue.length > 0 && queue[0]?.settled === true) {
      take(queue[0] as Entry, committed);
      queue.shift();
    }
    const head = queue[0];
    if (head !== undefined) take(head, committed);
    return committed;
  };

  /** Only a call that has not started reads as queued; one running beside the head is just printed later. */
  const queuedLine = (entry: Entry): string =>
    entry.started ? entry.callLine : `${entry.callLine}${theme.dim(" (queued)")}`;

  const openLines = (): string[] =>
    queue.filter((entry) => !entry.announced).flatMap((entry) => [queuedLine(entry), ...entry.extra]);

  const update = (committed: readonly string[], passthrough = false): ToolStreamUpdate => ({
    committed,
    open: openLines(),
    passthrough,
  });

  /** A line the queue cannot account for, said out loud rather than dropped. */
  const orphan = (line: string): string => `${line}${theme.dim("  (no matching call)")}`;

  const resultLine = (toolName: string, output: unknown): string =>
    theme.dim(`  ${options.tools?.result(toolName, output) ?? summarizeOutput(output)}`);

  return {
    push(event) {
      switch (event.type) {
        case "tool-call": {
          const entry: Entry = {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            callLine: formatCall(
              event.toolName,
              options.tools?.call(event.toolName, event.input) ?? oneLine(event.input),
              theme,
            ),
            extra: [],
            settled: false,
            announced: false,
            started: false,
          };
          queue.push(entry);
          // Only the head is on air; a call that arrives behind one waits.
          return update(queue.length === 1 ? drain() : NOTHING);
        }

        case "tool-start": {
          const entry = find(event.toolCallId);
          if (entry !== undefined) entry.started = true;
          return update(NOTHING);
        }

        case "tool-approval-request": {
          askedFor.set(event.approvalId, event.toolCallId);
          if (options.approvalsPromptedElsewhere === true) return update(NOTHING);
          const line = theme.warning(`? ${event.summary}  (${event.danger})`);
          return update(hold(find(event.toolCallId), line));
        }

        case "tool-approval-resolved": {
          if (options.approvalsPromptedElsewhere === true && event.decidedBy === "user") {
            return update(NOTHING);
          }
          const mark =
            event.decision === "approved" ? theme.success("approved") : theme.danger("denied");
          const by = event.decidedBy === "user" ? "" : theme.dim(` by ${event.decidedBy}`);
          const why = event.reason === undefined ? "" : theme.dim(` — ${event.reason}`);
          const entry = find(askedFor.get(event.approvalId) ?? "");
          return update(hold(entry, `  ${mark}${by}${why}`));
        }

        case "tool-result": {
          const entry = find(event.toolCallId);
          const line = resultLine(event.toolName, event.output);
          if (entry === undefined) return update([orphan(`${theme.label(event.toolName)}${line}`)]);
          entry.extra.push(line);
          entry.settled = true;
          return update(drain());
        }

        case "tool-error": {
          const entry = find(event.toolCallId);
          const line = theme.danger(`  ${event.error.code}: ${event.error.message}`);
          if (entry === undefined) return update([orphan(`${theme.label(event.toolName)}${line}`)]);
          entry.extra.push(line);
          entry.settled = true;
          return update(drain());
        }

        /**
         * Both ways a run ends. Anything still queued is abandoned here rather
         * than in the host's cleanup, so its lines land before the finish line
         * instead of after it.
         */
        case "run-finish":
        case "error":
          return update(abandon(), true);

        default:
          return update(NOTHING, true);
      }
    },

    open: openLines,

    groups: () =>
      queue.map(({ toolCallId, toolName, input, settled, announced, started }) => ({
        toolCallId,
        toolName,
        input,
        settled,
        announced,
        started,
      })),

    flush: () => abandon(),
  };

  /**
   * A call with no result is not a call that never happened, and a reader who
   * is not told assumes a rendering bug (the same asymmetry as a tool error the
   * model sees and the screen does not).
   */
  function abandon(): string[] {
    const committed: string[] = [];
    for (const entry of queue) {
      // On air or started means interrupted; never started means not run; answered needs no note.
      const running = entry.announced || entry.started;
      if (!entry.announced) {
        committed.push(
          entry.settled || running ? entry.callLine : `${entry.callLine}${theme.dim(" (not run)")}`,
        );
        entry.announced = true;
      }
      committed.push(...entry.extra);
      entry.extra = [];
      if (running && !entry.settled) committed.push(theme.dim("  (interrupted)"));
    }
    queue.length = 0;
    askedFor.clear();
    return committed;
  }

  /** A line belonging to a call: out now if it is on air, held back if not. */
  function hold(entry: Entry | undefined, line: string): readonly string[] {
    if (entry === undefined) return [orphan(line)];
    if (entry.announced) return [line];
    entry.extra.push(line);
    return NOTHING;
  }
}

/**
 * The same pairing, for a conversation being read back rather than watched.
 *
 * A stored turn has the calls in the assistant's message and the answers in the
 * `tool` message after it, which is what the model's API requires and what the
 * log keeps. Replayed message by message, that reads as every question followed
 * by every answer — the same complaint as the live stream, arriving by a
 * different road, so it is answered in the same place rather than in each host.
 *
 * Display only. The result is never handed to a model or written to a log: the
 * history the loop keeps grows by appending and nothing reorders it, which is
 * the whole basis of prompt caching (§5.12).
 */
export function pairToolResults(messages: readonly ModelMessage[]): ModelMessage[] {
  const taken = new Set<unknown>();
  const results = new Map<string, unknown>();
  for (const message of messages) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const id = (part as { toolCallId?: unknown }).toolCallId;
      if (typeof id === "string" && !results.has(id)) results.set(id, part);
    }
  }

  const paired: ModelMessage[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      paired.push(message);
      continue;
    }

    const content = message.content.flatMap((part) => {
      const record = part as { type?: unknown; toolCallId?: unknown };
      if (record.type !== "tool-call" || typeof record.toolCallId !== "string") return [part];
      const answer = results.get(record.toolCallId);
      if (answer === undefined) return [part];
      taken.add(answer);
      return [part, answer];
    }) as ModelMessage["content"];

    // A `tool` message whose answers all moved up has nothing left to show, and
    // an empty one would leave a header standing over nothing.
    const left = (content as readonly unknown[]).filter((part) => !taken.has(part));
    if (message.role === "tool" && left.length === 0) continue;
    paired.push({ ...message, content: (message.role === "tool" ? left : content) } as ModelMessage);
  }

  return paired;
}

/**
 * Tool output is data, not prose, and printing all of it drowns the run. What a
 * reader wants is confirmation that something came back and roughly how much.
 */
function summarizeOutput(output: unknown): string {
  if (output === null || output === undefined) return "(no output)";
  if (typeof output === "string") return oneLine(output);
  if (Array.isArray(output)) return `${String(output.length)} items`;
  if (typeof output === "object") {
    const keys = Object.keys(output as object);
    return keys.length === 0 ? "{}" : oneLine(output);
  }
  return String(output);
}
