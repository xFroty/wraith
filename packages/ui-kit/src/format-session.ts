import {
  callLine,
  toolResultValue,
  type ModelMessage,
  type SessionRecord,
  type ToolDescriber,
  type Usage,
} from "@wraith-ai/core";
import { usageLine } from "./format-event";
import { plainTheme, type Theme } from "./theme";

/**
 * A stored session, on its way to a screen (§8.1).
 *
 * These moved out of `wraith sessions` when the TUI's session picker needed the
 * same three things — a title, a transcript, a record log — and the CLI is
 * repointed at them rather than keeping its own copies. A formatter that lives
 * in two packages is two formatters, and the one nobody edits is the one that
 * goes stale.
 */

/** Long tool output is data, not prose; a transcript is unreadable with it. */
const BODY_LIMIT = 2_000;

export interface MessageFormatOptions {
  /** Shown before the role, so a reader can refer to a turn by number. */
  index?: number;
  limit?: number;
  theme?: Theme;
  /**
   * The same seam the live stream uses (§8.1), so a resumed conversation reads
   * like the turn that produced it rather than like a log file.
   */
  tools?: ToolDescriber;
}

/**
 * One message as lines, header first.
 *
 * Lines rather than a block of text: the CLI joins them and Ink renders them
 * one `<Text>` at a time, and a formatter returning `\n`-joined prose makes the
 * second of those impossible.
 */
export function formatMessage(
  message: ModelMessage,
  options: MessageFormatOptions = {},
): string[] {
  const theme = options.theme ?? plainTheme;
  const limit = options.limit ?? BODY_LIMIT;
  const label = options.index === undefined
    ? theme.label(message.role)
    : `${theme.dim(`[${String(options.index)}]`)} ${theme.label(message.role)}`;

  const body = messageBody(message.content, options.tools);
  const trimmed = body.length > limit ? `${body.slice(0, limit)}… (truncated)` : body;
  return [label, ...trimmed.split("\n")];
}

/** The parts a transcript can show, flattened. Anything else names its type. */
export function messageBody(
  content: ModelMessage["content"],
  tools?: ToolDescriber,
): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);

  return (content as readonly unknown[])
    .map((part) => {
      const record = part as Record<string, unknown>;
      const name = String(record.toolName);
      switch (record.type) {
        case "text":
          return String(record.text ?? "");
        case "tool-call":
          return `→ ${callLine(name, tools?.call(name, record.input) ?? JSON.stringify(record.input))}`;
        case "tool-result": {
          // Unwrapped first: a stored result is the text a model reads, not the
          // value the tool returned, and a describer handed the wrapper answers
          // confidently and wrongly (§8.1).
          const value = toolResultValue(record.output);
          const described = value === undefined ? undefined : tools?.result(name, value);
          return `← ${name}: ${described ?? JSON.stringify(record.output)}`;
        }
        default:
          return `(${String(record.type)})`;
      }
    })
    .join("\n");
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
    case "checkpoint":
      return `${head}checkpoint messages=${String(record.messages)}${
        record.title === undefined ? "" : ` title=${JSON.stringify(record.title)}`
      }${record.model === undefined ? "" : ` model=${record.model}`} usage=${usageLine(record.usage)}`;
  }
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
 * The log keeps the whole history of it — `show --raw` puts a `meta` record
 * exactly where the model changed — so this only answers the last one.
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
 * afterwards. Both, because neither alone is enough.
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
 * `—` for an absent figure, never `$0.00`: zero is true for a local model and a
 * lie for a gateway whose prices nobody wrote down, and the two are told apart
 * only by whether a price exists (§5.16.4).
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
  // A tilde rather than a footnote: this shows up in a status bar and a table
  // column, and both are places where a sentence does not fit.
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
