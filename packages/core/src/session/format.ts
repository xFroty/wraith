import type { ModelMessage } from "../agent/messages";
import { WRAITH } from "../app";
import { AgentError, type SerializedError } from "../errors";
import {
  FINISH_REASONS,
  USAGE_KEYS,
  type CostSource,
  type FinishReason,
  type Usage,
  addUsage,
} from "../events/types";
import type { FileChange } from "../tools/change";
import {
  APPROVAL_DECIDED_BY,
  APPROVAL_DECISIONS,
  type ApprovalDecidedBy,
  type ApprovalDecision,
} from "../permissions/types";
import { type Session, type SessionSummary, checkoutOf, sourceOf } from "./session";

/**
 * A stored session is a log of records, not a serialised object (§5.7).
 *
 * Writing only ever appends, so the cost of a turn does not grow with the
 * length of the conversation, and a crash damages the last line instead of the
 * whole history. The `Session` a caller holds is a projection of the log,
 * rebuilt by `project()`.
 *
 * `checkpoint` closes every append and carries running totals. It duplicates
 * what the preceding records already say, on purpose: it lets `list()` answer
 * from the first and last few kilobytes of a file instead of parsing megabytes
 * of history, and it marks the last point known to be complete.
 */

export const SESSION_FORMAT_VERSION = 5;

/**
 * Where a session's name came from, weakest first.
 *
 * The order is the rule: a model may replace the line taken from the first
 * message, and nothing may replace a name a person chose. Ranking them here
 * rather than in whoever appends the record makes "the human wins forever"
 * executable instead of merely written down — a second front end cannot get it
 * wrong by forgetting to check (§5.7).
 */
export const TITLE_SOURCES = ["message", "model", "user"] as const;
export type TitleSource = (typeof TITLE_SOURCES)[number];

function titleRank(source: TitleSource): number {
  return TITLE_SOURCES.indexOf(source);
}

/** Major of `ai` that wrote the file. Bumped together with the dependency. */
export const SDK_MAJOR = 7;

interface RecordBase {
  seq: number;
  ts: number;
}

export type SessionRecord = RecordBase &
  (
    | {
        type: "header";
        formatVersion: number;
        sdkMajor: number;
        id: string;
        createdAt: number;
        meta: Record<string, unknown>;
      }
    | { type: "message"; message: ModelMessage }
    | { type: "usage"; usage: Usage }
    | {
        type: "compaction";
        summary: string;
        /**
         * How many of the immediately preceding messages survive verbatim.
         * Counted rather than pointed at by `seq`, so whoever compacts does not
         * need to know where the store will place the record.
         */
        keptMessages: number;
        droppedMessages: number;
        tokensBefore: number;
        tokensAfter: number;
      }
    /**
     * Who let a tool call through, why, and what deciding it cost.
     *
     * Without this the verdict is a stream event and nothing else: it reaches a
     * live terminal and dies with the process, so a session read back later
     * shows the call and not the decision behind it — the one thing worth
     * auditing about an unattended run.
     *
     * `usage` here is attribution, not bookkeeping: the same tokens also arrive
     * as an ordinary `usage` record beside this one. Only `usage` records move
     * the running totals, so nothing that adds up a log has to know which kinds
     * of record are allowed to spend money (§5.13).
     */
    | {
        type: "approval";
        toolCallId: string;
        toolName: string;
        decision: ApprovalDecision;
        decidedBy: ApprovalDecidedBy;
        reason?: string;
        usage?: Usage;
      }
    | { type: "meta"; meta: Record<string, unknown> }
    /**
     * A name for the session, from a model or from a person (format 4).
     *
     * Until now the name was derived — the first line of the first user turn —
     * and derived names are often useless: "fix this", "and now the same for
     * Windows", a pasted stack trace. A picker showing those is barely better
     * than one showing identifiers, which is what the fields in `checkpoint`
     * were added to avoid.
     *
     * A record rather than a store method, because the log is the truth here as
     * everywhere else: it makes `/rename` the same mechanism as auto-titling
     * instead of a second one, and it keeps `SessionStore` at six methods.
     */
    | { type: "title"; title: string; source: TitleSource }
    /**
     * The system prompt as it was sent (format 5), written only when it changes.
     * A resumed session sends this one rather than a freshly built one, whose
     * date or directory listing may differ — and a system prompt that differs by
     * one character is a prompt cache lost for the whole history (§5.12, rule 6).
     */
    | { type: "system"; text: string }
    /**
     * What a write did to a file, for a screen (format 5). The fold never reads
     * it, so it has no road to the model (§8.1).
     */
    | { type: "change"; toolCallId: string; change: FileChange }
    /**
     * How a run ended (format 5), so a resumed conversation can draw the line
     * the live one ended with — and the error, when there was one.
     */
    | { type: "finish"; reason: FinishReason; error?: SerializedError }
    /**
     * The closing record of every append, and the only one `list()` reads.
     *
     * Format 3 adds three fields that were already in the log and unreachable
     * from its last few kilobytes: the model, its provider, and a title. A
     * session picker that had to parse whole histories to show a list is a
     * picker that gets written without them (§5.7).
     */
    | {
        type: "checkpoint";
        messages: number;
        usage: Usage;
        title?: string;
        /**
         * Format 4. Carried so a process that resumes an existing session knows
         * whether it is allowed to re-title it without replaying the whole log
         * to find out.
         */
        titleSource?: TitleSource;
        model?: string;
        provider?: string;
      }
  );

export type SessionRecordType = SessionRecord["type"];

/** Omit over a union collapses it to the shared keys, so distribute first. */
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/** What a caller hands to `append`. The store stamps `seq` and `ts`. */
export type SessionRecordInput = DistributiveOmit<SessionRecord, "seq" | "ts">;

const RECORD_TYPES: readonly SessionRecordType[] = [
  "header",
  "message",
  "usage",
  "compaction",
  "approval",
  "meta",
  "title",
  "system",
  "change",
  "finish",
  "checkpoint",
];

export function encodeRecord(record: SessionRecord): string {
  return JSON.stringify(record);
}

export function stampRecords(
  inputs: readonly SessionRecordInput[],
  startSeq: number,
  ts: number,
): SessionRecord[] {
  return inputs.map((input, index) => ({ ...input, seq: startSeq + index, ts }) as SessionRecord);
}

function corrupt(message: string, details: Record<string, unknown> = {}): AgentError {
  return new AgentError("session/corrupt", message, { details });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requireNumber(source: Record<string, unknown>, key: string, where: string): number {
  const value = source[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw corrupt(`Session record ${where} has no numeric "${key}".`, { key });
  }
  return value;
}

function requireString(source: Record<string, unknown>, key: string, where: string): string {
  const value = source[key];
  if (typeof value !== "string") {
    throw corrupt(`Session record ${where} has no string "${key}".`, { key });
  }
  return value;
}

/**
 * Narrow, but not forgiving: coercing an author the reader does not recognise
 * into a known one would put a person's name on a decision nobody made.
 */
function requireOneOf<T extends string>(
  source: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  where: string,
): T {
  const value = source[key];
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw corrupt(`Session record ${where} has an unknown "${key}".`, { key, value });
  }
  return value as T;
}

const COST_SOURCES: readonly CostSource[] = ["provider", "estimate"];

function readUsage(value: unknown): Usage {
  const source = asRecord(value);
  if (source === null) return {};
  const usage: Usage = {};
  for (const key of USAGE_KEYS) {
    const found = source[key];
    if (typeof found === "number" && Number.isFinite(found)) usage[key] = found;
  }

  // The one field in `Usage` that is not a counter, so the one field this loop
  // cannot carry. Named here rather than added to `USAGE_KEYS`, because a list
  // of numbers that quietly contains a string is worse than two lists (§5.16.1).
  const costSource = source.costSource;
  if (typeof costSource === "string" && COST_SOURCES.includes(costSource as CostSource)) {
    usage.costSource = costSource as CostSource;
  }
  return usage;
}

function readMeta(value: unknown): Record<string, unknown> {
  return asRecord(value) ?? {};
}

function readChange(value: unknown, where: string): FileChange {
  const source = asRecord(value);
  if (source === null) throw corrupt(`Session record ${where} has no change.`);
  const change: FileChange = {
    path: requireString(source, "path", where),
    startLine: requireNumber(source, "startLine", where),
    before: requireString(source, "before", where),
    after: requireString(source, "after", where),
  };
  if (source.cut === true) change.cut = true;
  if (typeof source.lead === "string") change.lead = source.lead;
  return change;
}

/**
 * Validation is deliberately narrow: shape and primitives, never the message
 * body. A `ModelMessage` belongs to the SDK, so re-validating it here would
 * mean maintaining a copy of someone else's schema.
 */
export function parseRecord(raw: unknown, where: string): SessionRecord {
  const source = asRecord(raw);
  if (source === null) throw corrupt(`Session record ${where} is not an object.`);

  const type = source.type;
  if (typeof type !== "string" || !RECORD_TYPES.includes(type as SessionRecordType)) {
    throw corrupt(`Session record ${where} has an unknown type.`, { type });
  }

  const seq = requireNumber(source, "seq", where);
  const ts = requireNumber(source, "ts", where);

  switch (type as SessionRecordType) {
    case "header":
      return {
        seq,
        ts,
        type: "header",
        formatVersion: requireNumber(source, "formatVersion", where),
        sdkMajor: typeof source.sdkMajor === "number" ? source.sdkMajor : SDK_MAJOR,
        id: requireString(source, "id", where),
        createdAt: requireNumber(source, "createdAt", where),
        meta: readMeta(source.meta),
      };
    case "message": {
      const message = asRecord(source.message);
      if (message === null) throw corrupt(`Session record ${where} has no message.`);
      return { seq, ts, type: "message", message: message as unknown as ModelMessage };
    }
    case "usage":
      return { seq, ts, type: "usage", usage: readUsage(source.usage) };
    case "compaction":
      return {
        seq,
        ts,
        type: "compaction",
        summary: requireString(source, "summary", where),
        keptMessages: requireNumber(source, "keptMessages", where),
        droppedMessages: requireNumber(source, "droppedMessages", where),
        tokensBefore: requireNumber(source, "tokensBefore", where),
        tokensAfter: requireNumber(source, "tokensAfter", where),
      };
    case "approval": {
      const record: Extract<SessionRecord, { type: "approval" }> = {
        seq,
        ts,
        type: "approval",
        toolCallId: requireString(source, "toolCallId", where),
        toolName: requireString(source, "toolName", where),
        decision: requireOneOf(source, "decision", APPROVAL_DECISIONS, where),
        decidedBy: requireOneOf(source, "decidedBy", APPROVAL_DECIDED_BY, where),
      };
      if (typeof source.reason === "string") record.reason = source.reason;
      if (source.usage !== undefined) record.usage = readUsage(source.usage);
      return record;
    }
    case "meta":
      return { seq, ts, type: "meta", meta: readMeta(source.meta) };
    case "title":
      return {
        seq,
        ts,
        type: "title",
        title: requireString(source, "title", where),
        source: requireOneOf(source, "source", TITLE_SOURCES, where),
      };
    case "system":
      return { seq, ts, type: "system", text: requireString(source, "text", where) };
    case "change":
      return {
        seq,
        ts,
        type: "change",
        toolCallId: requireString(source, "toolCallId", where),
        change: readChange(source.change, where),
      };
    case "finish": {
      const record: Extract<SessionRecord, { type: "finish" }> = {
        seq,
        ts,
        type: "finish",
        reason: requireOneOf(source, "reason", FINISH_REASONS, where),
      };
      const error = asRecord(source.error);
      if (error !== null) {
        record.error = {
          code: requireString(error, "code", where) as SerializedError["code"],
          message: requireString(error, "message", where),
          details: asRecord(error.details) ?? {},
        };
      }
      return record;
    }
    case "checkpoint": {
      const record: Extract<SessionRecord, { type: "checkpoint" }> = {
        seq,
        ts,
        type: "checkpoint",
        messages: requireNumber(source, "messages", where),
        usage: readUsage(source.usage),
      };
      // Absent in every log written before format 3, which is why they are
      // optional rather than defaulted to an empty string: "not recorded" and
      // "recorded as nothing" are different answers in a listing.
      if (typeof source.title === "string") record.title = source.title;
      const titleSource = source.titleSource;
      if (typeof titleSource === "string" && (TITLE_SOURCES as readonly string[]).includes(titleSource)) {
        record.titleSource = titleSource as TitleSource;
      }
      if (typeof source.model === "string") record.model = source.model;
      if (typeof source.provider === "string") record.provider = source.provider;
      return record;
    }
  }
}

export interface DecodedLog {
  records: SessionRecord[];
  /** Trailing bytes from an interrupted write, dropped rather than mourned. */
  droppedTrailingLine: boolean;
}

/**
 * A half-written last line is expected, not exceptional: the process can die
 * mid-append. Anything malformed *before* the end is corruption and says so.
 */
export function decodeLog(text: string): DecodedLog {
  const lines = text.split("\n");
  const records: SessionRecord[] = [];
  let droppedTrailingLine = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;

    const isLast = index === lines.length - 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      if (isLast) {
        droppedTrailingLine = true;
        continue;
      }
      throw corrupt(`Session log line ${index + 1} is not valid JSON.`, {
        line: index + 1,
        cause: String(error),
      });
    }
    records.push(parseRecord(parsed, `on line ${index + 1}`));
  }

  return { records, droppedTrailingLine };
}

export type Migration = (records: SessionRecord[]) => SessionRecord[];

/**
 * Keyed by the version being migrated *from*.
 *
 * 1 → 2 added the `approval` record. Nothing already written changes meaning,
 * so the step is identity and the bump buys one thing: a build that predates
 * the record meets "update wraith to open this" instead of "unknown record
 * type", which is a corruption error for a file that is not corrupt.
 */
export const migrations: Record<number, Migration> = {
  1: (records) => records,
  /**
   * 2 → 3 added three optional fields to `checkpoint`. Nothing already written
   * changes meaning, so this is identity too — and back-filling would mean
   * replaying whole logs on open, which is the cost the format exists to avoid.
   * A listing of older sessions shows the fields as absent, which they are.
   */
  2: (records) => records,
  /**
   * 3 → 4 added the `title` record and one more optional checkpoint field.
   * Identity for the third time, and for the third time the bump is not
   * pointless: an older build meets "update wraith" rather than reading a
   * `title` record as a corrupt one.
   */
  3: (records) => records,
  /**
   * 4 → 5 added `system`, `change` and `finish`, all optional. An old log
   * resumed simply has no stored prompt and gets its first `system` record on
   * the next turn (§5.12, rule 6).
   */
  4: (records) => records,
};

export function migrate(
  records: SessionRecord[],
  fromVersion: number,
  table: Record<number, Migration> = migrations,
): SessionRecord[] {
  let current = records;
  for (let version = fromVersion; version < SESSION_FORMAT_VERSION; version += 1) {
    const step = table[version];
    if (step === undefined) {
      throw new AgentError(
        "session/unsupported-version",
        `This session was written in format ${fromVersion}, and no migration to ${SESSION_FORMAT_VERSION} exists.`,
        { details: { fromVersion, targetVersion: SESSION_FORMAT_VERSION } },
      );
    }
    current = step(current);
  }
  return current;
}

export function headerOf(records: readonly SessionRecord[]): Extract<
  SessionRecord,
  { type: "header" }
> {
  const header = records[0];
  if (header === undefined || header.type !== "header") {
    throw corrupt("Session log does not start with a header record.");
  }
  return header;
}

/** Reading a file from the future is a clear stop, not a silent divergence. */
export function assertReadableVersion(formatVersion: number, appName = WRAITH.name): void {
  if (formatVersion > SESSION_FORMAT_VERSION) {
    throw new AgentError(
      "session/unsupported-version",
      `This session was written in format version ${formatVersion}, but this build understands up to ${SESSION_FORMAT_VERSION}. Update ${appName} to open it.`,
      { details: { formatVersion, supported: SESSION_FORMAT_VERSION } },
    );
  }
}

/**
 * The summary re-enters the conversation as a user turn, labelled so the model
 * reads it as a briefing rather than as a fresh instruction.
 */
export function summaryMessage(summary: string): ModelMessage {
  return {
    role: "user",
    content: `[Summary of the earlier conversation, which has been compacted away]\n\n${summary}`,
  };
}

/**
 * The log replayed into the object the caller works with.
 *
 * Compaction is applied literally: replaced messages are gone from the result
 * and one summary message stands in their place, so a resumed session feeds
 * the model exactly what it saw before the restart.
 */
interface Projection {
  messages: ModelMessage[];
  usage: Usage;
  meta: Record<string, unknown>;
  system: string | undefined;
}

/**
 * One fold, used both to rebuild a session from its whole log and to advance a
 * session a caller already holds. Two implementations of this would be two
 * chances to disagree about what a record means.
 */
function fold(
  base: Projection,
  records: readonly (SessionRecord | SessionRecordInput)[],
): Projection {
  let messages = base.messages;
  let usage = base.usage;
  let meta = base.meta;
  let system = base.system;

  for (const record of records) {
    switch (record.type) {
      case "message":
        messages = [...messages, record.message];
        break;
      case "system":
        system = record.text;
        break;
      case "usage":
        usage = addUsage(usage, record.usage);
        break;
      case "compaction":
        messages = [
          summaryMessage(record.summary),
          ...messages.slice(messages.length - record.keptMessages),
        ];
        break;
      case "meta":
        meta = { ...meta, ...record.meta };
        break;
      default:
        break;
    }
  }

  return { messages, usage, meta, system };
}

export function project(records: readonly SessionRecord[]): Session {
  const header = headerOf(records);
  assertReadableVersion(header.formatVersion);

  const folded = fold(
    { messages: [], usage: {}, meta: { ...header.meta }, system: undefined },
    records,
  );
  const last = records[records.length - 1];

  return {
    id: header.id,
    createdAt: header.createdAt,
    updatedAt: last?.ts ?? header.ts,
    messages: folded.messages,
    usage: folded.usage,
    meta: folded.meta,
    ...(folded.system === undefined ? {} : { system: folded.system }),
  };
}

/**
 * The in-memory twin of appending to the log: what the caller's session looks
 * like once the store has written these records.
 */
export function applyRecords(
  session: Session,
  records: readonly SessionRecordInput[],
  now = Date.now(),
): Session {
  const folded = fold(
    { messages: session.messages, usage: session.usage, meta: session.meta, system: session.system },
    records,
  );

  return {
    ...session,
    updatedAt: records.length === 0 ? session.updatedAt : now,
    messages: folded.messages,
    usage: folded.usage,
    meta: folded.meta,
    ...(folded.system === undefined ? {} : { system: folded.system }),
  };
}

export interface LogStats {
  messages: number;
  usage: Usage;
  /** The session's name. Which of the three sources set it decides who may replace it. */
  title?: string;
  titleSource?: TitleSource;
  model?: string;
  provider?: string;
}

export const emptyStats: LogStats = { messages: 0, usage: {} };

const TITLE_LIMIT = 80;

/**
 * A session's name, taken from the first thing the user asked for.
 *
 * Written by the fold rather than by a store, because a store's job is to save
 * state, not to invent it. It is the floor, not the answer: a model writes a
 * better one from M7, and this is what a session is called until it does — and
 * what it stays called when there is no model to ask (§5.7).
 */
function titleFrom(message: ModelMessage): string | undefined {
  if (message.role !== "user") return undefined;

  const text =
    typeof message.content === "string"
      ? message.content
      : (message.content as readonly unknown[])
          .map((part) => {
            const record = part as Record<string, unknown>;
            return record.type === "text" ? String(record.text ?? "") : "";
          })
          .join(" ");

  const line = text.split("\n").find((candidate) => candidate.trim() !== "")?.trim();
  if (line === undefined || line === "") return undefined;
  return line.length <= TITLE_LIMIT ? line : `${line.slice(0, TITLE_LIMIT - 1)}…`;
}

/**
 * Running totals, advanced record by record.
 *
 * Incremental on purpose: a store appending to a four-megabyte log must not
 * have to replay it to learn what its next checkpoint should say.
 */
export function advanceStats(
  stats: LogStats,
  records: readonly (SessionRecord | SessionRecordInput)[],
): LogStats {
  let messages = stats.messages;
  let usage = stats.usage;
  let title = stats.title;
  let titleSource = stats.titleSource;
  let model = stats.model;
  let provider = stats.provider;

  for (const record of records) {
    switch (record.type) {
      case "message": {
        messages += 1;
        // The first user turn only: a summary re-entering as a user message
        // after compaction must not rename a session halfway through, and
        // neither must the first prompt of a resumed one.
        if (title === undefined) {
          const derived = titleFrom(record.message);
          if (derived !== undefined) {
            title = derived;
            titleSource = "message";
          }
        }
        break;
      }
      case "title":
        // Equal rank replaces, so a second `/rename` works; lower rank does
        // not, so a model cannot undo one.
        if (titleSource === undefined || titleRank(record.source) >= titleRank(titleSource)) {
          title = record.title;
          titleSource = record.source;
        }
        break;
      case "compaction":
        messages = record.keptMessages + 1;
        break;
      case "usage":
        usage = addUsage(usage, record.usage);
        break;
      case "meta":
        // The loop writes these only when the identity changes, so the last one
        // is what the session is running now.
        if (typeof record.meta.model === "string") model = record.meta.model;
        if (typeof record.meta.provider === "string") provider = record.meta.provider;
        break;
      default:
        break;
    }
  }

  return {
    messages,
    usage,
    ...(title === undefined ? {} : { title }),
    ...(titleSource === undefined ? {} : { titleSource }),
    ...(model === undefined ? {} : { model }),
    ...(provider === undefined ? {} : { provider }),
  };
}

export function statsOf(records: readonly SessionRecord[]): LogStats {
  return advanceStats(emptyStats, records);
}

/**
 * The checkpoint read back as what it is: a `LogStats` written down.
 *
 * Two callers needed this and each built it by hand — the file store when it
 * resumes a cursor, and the same store when it answers `list()` — which is one
 * question with two answers, the shape `summaryFrom` was introduced to end
 * (§5.7). The hand-built version in the resume path also dropped everything but
 * `messages` and `usage`, so a session appended to after a restart lost its
 * title, its model and its provider, and then re-derived the title from
 * whatever the user typed *next*. "Set once and never revised" held inside one
 * process and quietly did not across two.
 */
export function statsFromCheckpoint(
  checkpoint: Extract<SessionRecord, { type: "checkpoint" }> | null | undefined,
): LogStats {
  if (checkpoint === null || checkpoint === undefined) return emptyStats;
  return {
    messages: checkpoint.messages,
    usage: checkpoint.usage,
    ...(checkpoint.title === undefined ? {} : { title: checkpoint.title }),
    // A log written in format 3 has a title and no source for it. Treating that
    // as `message` is the honest reading: it is what every title was back then.
    ...(checkpoint.title === undefined
      ? {}
      : { titleSource: checkpoint.titleSource ?? ("message" as const) }),
    ...(checkpoint.model === undefined ? {} : { model: checkpoint.model }),
    ...(checkpoint.provider === undefined ? {} : { provider: checkpoint.provider }),
  };
}

export interface AppendPlan {
  records: SessionRecord[];
  stats: LogStats;
}

/**
 * Stamping and the closing checkpoint, in one place.
 *
 * Both stores go through this, which is what makes "the contract suite passes
 * on memory, therefore it passes on file" a fair conclusion rather than a hope.
 */
export function planAppend(
  inputs: readonly SessionRecordInput[],
  startSeq: number,
  ts: number,
  stats: LogStats,
): AppendPlan {
  const advanced = advanceStats(stats, inputs);
  const withCheckpoint: SessionRecordInput[] = [
    ...inputs,
    {
      type: "checkpoint",
      messages: advanced.messages,
      usage: advanced.usage,
      // Copied, exactly the way `messages` and `usage` are: the checkpoint
      // duplicates what the log already says so a listing can stop reading.
      ...(advanced.title === undefined ? {} : { title: advanced.title }),
      ...(advanced.titleSource === undefined ? {} : { titleSource: advanced.titleSource }),
      ...(advanced.model === undefined ? {} : { model: advanced.model }),
      ...(advanced.provider === undefined ? {} : { provider: advanced.provider }),
    },
  ];
  return { records: stampRecords(withCheckpoint, startSeq, ts), stats: advanced };
}

/**
 * One listing row, built from a header and the totals beside it.
 *
 * Both stores go through this. They used to derive a summary differently — the
 * file store from its last checkpoint, the memory store by projecting the whole
 * log — which is two answers to one question, and the contract suite could only
 * ever catch the parts they both happened to fill in.
 */
export function summaryFrom(
  header: Extract<SessionRecord, { type: "header" }>,
  updatedAt: number,
  stats: LogStats,
): SessionSummary {
  const summary: SessionSummary = {
    id: header.id,
    createdAt: header.createdAt,
    updatedAt,
    messageCount: stats.messages,
  };

  const source = sourceOf(header.meta);
  if (source !== undefined) summary.source = source;
  const checkout = checkoutOf(header.meta);
  if (checkout !== undefined) summary.checkout = checkout;
  if (stats.title !== undefined) summary.title = stats.title;
  if (stats.model !== undefined) summary.model = stats.model;
  if (stats.provider !== undefined) summary.provider = stats.provider;
  // Absent stays absent: a session whose provider published no prices costs an
  // unknown amount, not nothing (§5.16.4).
  if (stats.usage.costMicros !== undefined) summary.costMicros = stats.usage.costMicros;
  return summary;
}

/** The opening records of a fresh session: its header, then any seeded history. */
export function initialRecords(session: Session): SessionRecordInput[] {
  return [
    {
      type: "header",
      formatVersion: SESSION_FORMAT_VERSION,
      sdkMajor: SDK_MAJOR,
      id: session.id,
      createdAt: session.createdAt,
      meta: session.meta,
    },
    ...session.messages.map((message) => ({ type: "message" as const, message })),
  ];
}
