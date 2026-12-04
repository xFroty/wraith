import {
  attachmentOf,
  describeImage,
  formatDuration,
  imageInfo,
  isHostMessage,
  toolResultValue,
  userInputOf,
  type Attachment,
  type FileChange,
  type ModelMessage,
  type SessionRecord,
  type SessionRecordInput,
  type ToolDescriber,
  type Usage,
} from "@wraith-ai/core";
import {
  formatCall,
  formatChangeUnder,
  formatResult,
  formatVerdict,
  underCall,
  usageLine,
  type Verdict,
} from "./format-event";
import {
  renderMarkdown,
  type DeferredTables,
  type MarkdownLine,
  type MarkdownOptions,
} from "./markdown";
import { plainTheme, type Theme } from "./theme";

/**
 * Formatters for stored sessions, shared by the CLI and the TUI.
 */

/**
 * Cap on one tool call or one tool result, in characters. Prose is never cut.
 */
const PART_LIMIT = 2_000;

export interface MessageFormatOptions {
  /** Shown before the role, so a reader can refer to a turn by number. */
  index?: number;
  /** Cap on one tool call or result. Prose is never cut. */
  limit?: number;
  theme?: Theme;
  /**
   * The describer the live stream uses, so a resumed conversation reads like
   * the turn that produced it.
   */
  tools?: ToolDescriber;
  /**
   * What each write did, by call id, drawn under its result the way the live
   * stream drew it. Stored in `change` records, not in messages.
   */
  changes?: ReadonlyMap<string, FileChange>;
  /** Verdicts to draw under their calls, by call id — the ones the stream showed. */
  verdicts?: ReadonlyMap<string, Verdict>;
  /** The mark a call's first line under it hangs from, as in the stream. Absent: `⎿`. */
  branch?: string;
  /**
   * Render the model's own words as markdown, the way the stream does.
   *
   * Defaults to on when a theme is given, so a resumed answer looks like a
   * streamed one. Off without a theme, so a caller asking for plain text gets
   * the source it stored.
   */
  markdown?: boolean;
  /**
   * Which turns get a role header.
   *
   * `all` for a listing, such as `wraith sessions show`, where the role is the
   * column a reader scans by. `user` for a transcript: the live stream heads
   * the prompt and nothing else, so a header on every turn would make a resumed
   * conversation read differently from the one that produced it.
   */
  labels?: "all" | "user";
  /**
   * Whether the model's reasoning appears. Off, like `formatEvent`'s, so a
   * replay drops what the stream drops.
   */
  reasoning?: boolean;
}

/**
 * One message as lines, header first.
 *
 * Lines rather than one `\n`-joined string, because Ink renders them one
 * `<Text>` at a time.
 */
export function formatMessage(
  message: ModelMessage,
  options: MessageFormatOptions & DeferredTables,
): MarkdownLine[];
export function formatMessage(message: ModelMessage, options?: MessageFormatOptions): string[];
export function formatMessage(
  message: ModelMessage,
  options: MessageFormatOptions & Partial<DeferredTables> = {},
): MarkdownLine[] {
  const theme = options.theme ?? plainTheme;
  // The host wrote it in the user's role; headed `user`, it would read as a prompt.
  const role = isHostMessage(message) ? "notice" : message.role;
  const label = options.index === undefined
    ? theme.label(role)
    : `${theme.dim(`[${String(options.index)}]`)} ${theme.label(role)}`;

  if (role === "notice") {
    const text = bodyLines(message.content, { limit: undefined, theme, reasoning: false });
    return [label, ...text.map((line) => (typeof line === "string" ? theme.dim(line) : line))];
  }

  // Only the assistant's. A prompt is what somebody typed and a tool result is
  // data; rendering either as markdown is a claim about text that never was any.
  const prose =
    (options.markdown ?? options.theme !== undefined) && message.role === "assistant";

  // The words as typed, then the images they refer to, the way the prompt was written.
  if (message.role === "user") {
    const input = userInputOf(message);
    return [label, ...input.text.split("\n"), ...input.attachments.map((image, at) => formatImage(image, at + 1, theme))];
  }

  const body = bodyLines(message.content, {
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.changes === undefined ? {} : { changes: options.changes }),
    ...(options.verdicts === undefined ? {} : { verdicts: options.verdicts }),
    ...(options.branch === undefined ? {} : { branch: options.branch }),
    // A theme means a screen, which gets the live stream's cap; a log gets more.
    limit: options.limit ?? (options.theme === undefined ? PART_LIMIT : undefined),
    theme,
    reasoning: options.reasoning === true,
    ...(prose ? { prose: { theme, ...(options.deferTables === true ? { deferTables: true } : {}) } } : {}),
  });

  // A body with nothing in it produces nothing at all, not a bare header. Pure
  // reasoning is such a body once it is dropped.
  if ((options.labels ?? "all") === "user") return body;

  return [label, ...body];
}

/**
 * One image as a dim line: `image 1: image/png, 1280×720, 96 KB`. A stored image
 * that no longer reads is named by its type rather than dropped.
 */
export function formatImage(image: Attachment, number: number, theme: Theme = plainTheme): string {
  let what: string;
  try {
    what = describeImage(imageInfo(image));
  } catch {
    what = `${image.mediaType}, unreadable`;
  }
  return theme.dim(`image ${String(number)}: ${what}`);
}

/** The parts a transcript can show, flattened. Anything else names its type. */
export function messageBody(
  content: ModelMessage["content"],
  tools?: ToolDescriber,
): string {
  return bodyLines(content, {
    ...(tools === undefined ? {} : { tools }),
    limit: Number.POSITIVE_INFINITY,
    theme: plainTheme,
    reasoning: true,
  })
    .map((line) => (typeof line === "string" ? line : line.rows.join("\n")))
    .join("\n");
}

interface BodyOptions {
  tools?: ToolDescriber;
  changes?: ReadonlyMap<string, FileChange>;
  verdicts?: ReadonlyMap<string, Verdict>;
  branch?: string;
  /** Absent means the live stream's own cap. */
  limit: number | undefined;
  theme: Theme;
  reasoning: boolean;
  /** Present when text parts are the model's own prose, so markdown applies. */
  prose?: MarkdownOptions & Partial<DeferredTables>;
}

function bodyLines(content: ModelMessage["content"], options: BodyOptions): MarkdownLine[] {
  if (typeof content === "string") return textLines(content, options);
  if (!Array.isArray(content)) return [JSON.stringify(content)];

  return (content as readonly unknown[]).flatMap((part, at, parts): MarkdownLine[] => {
    const record = part as Record<string, unknown>;
    const name = String(record.toolName);
    switch (record.type) {
      case "text":
        return textLines(String(record.text ?? ""), options);
      // Both tool lines are the live stream's own, so a resumed session reads
      // like the turn that produced it.
      case "tool-call": {
        const described = options.tools?.call(name, record.input) ?? JSON.stringify(record.input);
        const verdict = options.verdicts?.get(String(record.toolCallId));
        return [
          formatCall(name, described, options.theme, options.limit),
          ...(verdict === undefined ? [] : [underCall(formatVerdict(verdict, options.theme), true, options.branch)]),
        ];
      }
      case "tool-result": {
        const line = storedResult(name, record.output, options);
        const change = options.changes?.get(String(record.toolCallId));
        const diff = change === undefined ? [] : formatChangeUnder(change, options.theme);
        // Under its own call it needs nothing more; standing alone, as in a log
        // read message by message, it has to say whose answer it is.
        const previous = parts[at - 1] as { toolCallId?: unknown } | undefined;
        if (previous?.toolCallId !== record.toolCallId) return [`${options.theme.label(name)}${line}`, ...diff];
        // A verdict drawn under the call already hangs from it.
        const first = options.verdicts?.has(String(record.toolCallId)) !== true;
        return [
          underCall(line, first, options.branch),
          ...diff.map((row) => underCall(row, false, options.branch)),
        ];
      }
      case "file": {
        const image = attachmentOf(part);
        if (image === undefined) return ["(file)"];
        const number = parts.slice(0, at).filter((earlier) => attachmentOf(earlier) !== undefined).length + 1;
        return [formatImage(image, number, options.theme)];
      }
      case "reasoning": {
        // The text, or nothing: an empty part produces no lines.
        if (!options.reasoning) return [];
        const text = String(record.text ?? "");
        return text === "" ? [] : text.split("\n").map((line) => options.theme.dim(line));
      }
      default:
        return [`(${String(record.type)})`];
    }
  });
}

// No width: the transcript holds logical lines, and the frame wraps them
// when it paints, so a resize can rewrap them.
function textLines(text: string, options: BodyOptions): MarkdownLine[] {
  if (options.prose === undefined) return text.split("\n");
  const { deferTables, ...prose } = options.prose;
  return deferTables === true ? renderMarkdown(text, { ...prose, deferTables }) : renderMarkdown(text, prose);
}

/**
 * Unwrapped first: a stored result is the text a model reads, not the value the
 * tool returned, and a describer handed the wrapper answers wrongly. An error
 * has no value to describe, only the message the model saw.
 */
function storedResult(name: string, output: unknown, options: BodyOptions): string {
  const part = output as { type?: unknown; value?: unknown } | null | undefined;
  if (part?.type === "error-text") return options.theme.danger(`  ${String(part.value)}`);
  return formatResult(name, toolResultValue(output), options.theme, options.tools, options.limit);
}

/**
 * One stored record, for `--raw` and for anything debugging a log.
 *
 * Every record type is listed rather than defaulted, so adding one to the
 * format is a compile error here instead of a blank line in the output.
 */
export function formatRecord(record: SessionRecord, theme: Theme = plainTheme): string {
  const head = `${theme.dim(`#${String(record.seq)}`)} `;

  switch (record.type) {
    case "header":
      return `${head}header    format=${String(record.formatVersion)} sdk=${String(record.sdkMajor)} created=${timestamp(record.createdAt)}`;
    case "message":
      return `${head}message   ${theme.label(record.message.role)}`;
    case "usage":
      return `${head}usage     ${usageLine(record.usage)}`;
    case "compaction":
      return `${head}compact   kept=${String(record.keptMessages)} dropped=${String(record.droppedMessages)} ${String(record.tokensBefore)}→${String(record.tokensAfter)} tokens`;
    case "approval":
      return `${head}approval  ${formatApproval(record, theme)}`;
    case "meta":
      return `${head}meta      ${JSON.stringify(record.meta)}`;
    case "title":
      return `${head}title     ${JSON.stringify(record.title)} ${theme.dim(`by ${record.source}`)}`;
    case "system":
      return `${head}system    ${String(record.text.length)} chars`;
    case "change":
      return `${head}change    ${record.change.path} ${theme.dim(`from line ${String(record.change.startLine)}`)}`;
    case "finish":
      return `${head}finish    ${record.reason}${
        record.error === undefined ? "" : ` ${theme.danger(`${record.error.code}: ${record.error.message}`)}`
      }`;
    case "task":
      return `${head}task      ${record.id} ${record.state}${
        record.state === "stopped" ? theme.dim(` by ${record.by}`) : ""
      } ${record.label}`;
    case "checkpoint":
      return `${head}checkpoint messages=${String(record.messages)}${
        record.title === undefined ? "" : ` title=${JSON.stringify(record.title)}`
      }${record.model === undefined ? "" : ` model=${record.model}`} usage=${usageLine(record.usage)}`;
  }
}

/** A task record with or without the stamps a store adds. */
export type TaskNotice = Extract<SessionRecordInput, { type: "task" }>;

const STOPPED_BY = {
  user: "by the user",
  model: "by the model",
  host: "when the session ended",
} as const;

/**
 * A background task changing state, as one line. Nothing for a start: the
 * tool's result line has just said it.
 */
export function formatTask(record: TaskNotice, theme: Theme = plainTheme): string | undefined {
  switch (record.state) {
    case "started":
      return undefined;
    case "finished":
      return theme.dim(
        `task ${record.id} finished · ${record.label} · ${formatDuration(record.durationMs)}`,
      );
    case "failed":
      return theme.warning(
        `task ${record.id} failed · ${record.label} · ${formatDuration(record.durationMs)}`,
      );
    case "stopped":
      return theme.dim(`task ${record.id} stopped ${STOPPED_BY[record.by]} · ${record.label}`);
    case "lost":
      return theme.dim(`task ${record.id} is gone · ${record.label}`);
  }
}

/**
 * What the model was told about tools off its list, as one line: the list of
 * names is for the model, a count per server is for a person.
 */
/** The instruction files a message gave the model, as one line: their text is the user's own to read. */
export function formatInstructions(files: readonly string[], theme: Theme = plainTheme): string {
  return theme.dim(`instructions: ${files.length === 0 ? "given by the host" : files.join(", ")}`);
}

export function formatOnDemand(names: readonly string[], theme: Theme = plainTheme): string {
  if (names.length === 0) return theme.dim("tools on demand: none reachable now");
  const groups = new Map<string, number>();
  for (const name of names) {
    const at = name.lastIndexOf("__");
    const group = at === -1 ? name : name.slice(0, at);
    groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  const parts = [...groups].map(([group, count]) => `${group} (${String(count)})`);
  return theme.dim(`tools on demand: ${parts.join(", ")}`);
}

type ApprovalRecord = Extract<SessionRecord, { type: "approval" }>;

/**
 * The line an unattended run is read back for: not that a tool ran, but who let
 * it, on what grounds, and what asking cost.
 */
export function formatApproval(record: ApprovalRecord, theme: Theme = plainTheme): string {
  const verdict =
    record.decision === "approved" ? theme.success("approved") : theme.danger("denied");
  const reason = record.reason === undefined ? "" : theme.dim(` — ${record.reason}`);
  const cost = record.usage === undefined ? "" : theme.dim(` (cost: ${usageLine(record.usage)})`);
  return `${theme.label(record.toolName)}: ${verdict} by ${record.decidedBy}${reason}${cost}`;
}

/**
 * What the session is running now, from the projected meta.
 *
 * The log keeps every `meta` record, so this only answers for the last one.
 */
export function formatModelIdentity(meta: Record<string, unknown>): string {
  const model = typeof meta.model === "string" ? meta.model : null;
  if (model === null) return "(not recorded — session predates model tracking)";

  const provider = typeof meta.provider === "string" ? `${meta.provider}:` : "";
  const profile = typeof meta.profile === "string" ? ` (profile "${meta.profile}")` : "";
  const routed =
    typeof meta.routedProvider === "string" ? ` via ${meta.routedProvider}` : "";
  return `${provider}${model}${profile}${routed}`;
}

export function timestamp(value: number): string {
  return new Date(value).toISOString().replace("T", " ").slice(0, 19);
}

/**
 * A session as one line, for a listing or a picker.
 *
 * The title is what a person recognises a session by; the id is what they type
 * afterwards.
 */
export interface SessionRow {
  id: string;
  title?: string;
  source?: string;
  model?: string;
  updatedAt: number;
  messageCount: number;
  costMicros?: number;
}

export function formatSessionRow(row: SessionRow, theme: Theme = plainTheme): string {
  const title = row.title ?? theme.dim("(no title)");
  return [
    `  ${row.id.padEnd(24)}`,
    (row.source ?? "-").padEnd(6),
    timestamp(row.updatedAt),
    `${String(row.messageCount).padStart(4)} msg`,
    formatCost(row.costMicros).padStart(10),
    title,
  ].join("  ");
}

/**
 * Money, from micro-dollars.
 *
 * `—` for an absent figure, never `$0.00`: zero is true for a local model and
 * a lie for a gateway whose prices nobody wrote down. The two are told apart
 * only by whether a price exists.
 */
export function formatCost(micros: number | undefined, estimated = false): string {
  if (micros === undefined) return "—";

  const dollars = micros / 1_000_000;
  const rendered =
    dollars === 0
      ? "$0.00"
      : dollars < 0.0001
        ? "<$0.0001"
        : dollars < 1
          ? `$${dollars.toFixed(4)}`
          : `$${dollars.toFixed(2)}`;
  // A tilde marks an estimate: a status bar and a table column have no room
  // for a sentence.
  return estimated ? `~${rendered}` : rendered;
}

/** The same figure with its provenance spelled out, where there is room. */
export function costLine(usage: Usage): string {
  if (usage.costMicros === undefined) return "— (no prices for this model)";
  const rendered = formatCost(usage.costMicros, usage.costSource !== "provider");
  return usage.costSource === "provider"
    ? `${rendered} (from the provider)`
    : `${rendered} (estimated from token prices)`;
}
