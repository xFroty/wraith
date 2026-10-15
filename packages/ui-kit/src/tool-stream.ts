import type { AgentEvent, ModelMessage } from "@wraith-ai/core";
import {
  formatCall,
  formatChangeUnder,
  type FormatOptions,
  formatResult,
  formatVerdict,
  oneLine,
  underCall,
} from "./format-event";
import type { Theme } from "./theme";

/**
 * Pairs tool calls with their results and holds back lines that would print
 * out of order. A call whose place is settled goes out at once, and calls
 * behind it wait; the head is always settled. `committed` is append-only and
 * in order, and `open` shows what is still in flight. Out-of-order results
 * wait for the longest settled prefix; order holds, only timing moves.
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
  /** True once the loop has started it, held back or not. */
  readonly started: boolean;
}

export interface ToolStreamUpdate {
  /** Lines whose place is settled: append them and never look at them again. */
  readonly committed: readonly string[];
  /** Calls still waiting their turn, for a host with a live tail to redraw. */
  readonly open: readonly string[];
  /**
   * Whether the host should also render this event itself. Always a boolean,
   * never `undefined`: a host that routes by hand can forget one, silently.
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
  /** Whether a line under the call has hung from it yet. */
  branched: boolean;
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

  /** Only an unstarted call reads as queued; one running beside the head is printed later. */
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
    formatResult(toolName, output, theme, options.tools);

  /** A line under its call; the first one hangs from it. */
  const under = (entry: Entry, line: string): string => {
    const first = !entry.branched;
    entry.branched = true;
    return underCall(line, first, options.branch);
  };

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
            branched: false,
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
          const entry = find(askedFor.get(event.approvalId) ?? "");
          return update(hold(entry, formatVerdict(event, theme)));
        }

        case "tool-result": {
          const entry = find(event.toolCallId);
          const line = resultLine(event.toolName, event.output);
          const diff = event.change === undefined ? [] : formatChangeUnder(event.change, theme);
          if (entry === undefined) {
            return update([orphan(`${theme.label(event.toolName)}${line}`), ...diff]);
          }
          entry.extra.push(under(entry, line), ...diff.map((row) => under(entry, row)));
          entry.settled = true;
          return update(drain());
        }

        case "tool-error": {
          const entry = find(event.toolCallId);
          const line = theme.danger(`  ${event.error.code}: ${event.error.message}`);
          if (entry === undefined) return update([orphan(`${theme.label(event.toolName)}${line}`)]);
          entry.extra.push(under(entry, line));
          entry.settled = true;
          return update(drain());
        }

        /**
         * Both ways a run ends. Queued calls are abandoned here, so their lines
         * print before the finish line.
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
   * Empties the queue. A call with no result is marked `(interrupted)` if it
   * was on air or started, and `(not run)` otherwise. Without the mark a reader
   * takes the gap for a rendering bug.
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
      if (running && !entry.settled) committed.push(under(entry, theme.dim("  (interrupted)")));
    }
    queue.length = 0;
    askedFor.clear();
    return committed;
  }

  /** A line belonging to a call: out now if it is on air, held back if not. */
  function hold(entry: Entry | undefined, line: string): readonly string[] {
    if (entry === undefined) return [orphan(line)];
    const placed = under(entry, line);
    if (entry.announced) return [placed];
    entry.extra.push(placed);
    return NOTHING;
  }
}

/**
 * Moves each answer to sit right after its call, for display only. The result
 * is never handed to a model or written to a log: the loop's history grows by
 * appending and nothing reorders it, which is the basis of prompt caching.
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
