import { APP_NAME, type SessionRecord, type Usage, loadConfig, project } from "@wraith-ai/core";
import { openSessionStore, sessionDirOf } from "../store";

/**
 * Sessions, seen from the outside.
 *
 * The point is being able to look: a store whose files nobody ever reads is a
 * store whose bugs nobody ever finds.
 */

export interface SessionsOptions {
  cwd: string;
  /** Print the record log instead of the conversation. */
  raw?: boolean;
  /** Show only sessions started this way — "run" or "chat" (§8.2.2). */
  source?: string;
}

function open(options: SessionsOptions) {
  const { config, paths } = loadConfig({ cwd: options.cwd });
  return {
    store: openSessionStore(config, paths),
    dir: config.session.store === "memory" ? "(memory)" : sessionDirOf(config, paths),
  };
}

function when(timestamp: number): string {
  return new Date(timestamp).toISOString().replace("T", " ").slice(0, 19);
}

/**
 * Everything by default, with a column saying where each session came from.
 *
 * `--continue` filters by kind because a scheduled run must not wander into
 * somebody's conversation, but this command is for looking, and a listing that
 * hides rows is how you end up believing a session was lost (§8.2.2).
 */
export async function sessionsList(options: SessionsOptions): Promise<string> {
  const { store, dir } = open(options);
  const all = await store.list();
  const sessions =
    options.source === undefined
      ? all
      : all.filter((session) => (session.source ?? "") === options.source);

  if (sessions.length === 0) {
    const filtered = options.source === undefined ? "" : ` with source "${options.source}"`;
    return [`No sessions yet for this project${filtered}.`, `Looked in: ${dir}`].join("\n");
  }

  return [
    `${sessions.length} session(s) in ${dir}`,
    "",
    ...sessions.map(
      (session) =>
        `  ${session.id.padEnd(24)} ${(session.source ?? "-").padEnd(6)} ${when(session.updatedAt)}  ${String(session.messageCount).padStart(4)} messages`,
    ),
    "",
    `run "${APP_NAME} sessions show <id>" to read one`,
  ].join("\n");
}

function renderMessage(index: number, role: string, body: string): string {
  const text = body.length > 2_000 ? `${body.slice(0, 2_000)}… (truncated)` : body;
  return `[${index}] ${role}\n${text}\n`;
}

function bodyOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);

  return content
    .map((part: unknown) => {
      const record = part as Record<string, unknown>;
      switch (record.type) {
        case "text":
          return String(record.text ?? "");
        case "tool-call":
          return `→ ${String(record.toolName)}(${JSON.stringify(record.input)})`;
        case "tool-result":
          return `← ${String(record.toolName)}: ${JSON.stringify(record.output)}`;
        default:
          return `(${String(record.type)})`;
      }
    })
    .join("\n");
}

/**
 * Tokens, with the cached ones called out. A cache read costs a tenth of an
 * ordinary input token, so a bill that hides the split says nothing about the
 * money actually spent — and a cache that quietly stopped working looks
 * exactly like one that never worked (§5.12).
 */
function renderUsage(usage: Usage): string {
  const parts = [`in ${usage.inputTokens ?? 0}`, `out ${usage.outputTokens ?? 0}`];
  // Absent is not zero: a provider that never reported a total should not be
  // rendered as one that reported nothing was used.
  if (usage.totalTokens !== undefined) parts.push(`total ${usage.totalTokens}`);
  if (usage.cacheReadTokens !== undefined) parts.push(`cache read ${usage.cacheReadTokens}`);
  if (usage.cacheWriteTokens !== undefined) parts.push(`cache write ${usage.cacheWriteTokens}`);
  return parts.join(", ");
}

/**
 * What the session is running now. The log keeps the whole history of this —
 * `show --raw` puts a meta record exactly where the model changed.
 */
function describeModel(meta: Record<string, unknown>): string {
  const model = typeof meta.model === "string" ? meta.model : null;
  if (model === null) return "(not recorded — session predates model tracking)";

  const provider = typeof meta.provider === "string" ? `${meta.provider}:` : "";
  const profile = typeof meta.profile === "string" ? ` (profile "${meta.profile}")` : "";
  return `${provider}${model}${profile}`;
}

type ApprovalRecord = Extract<SessionRecord, { type: "approval" }>;

/**
 * The line an unattended run is read back for: not that a tool ran, but who
 * let it, on what grounds, and what asking cost.
 */
function renderApproval(record: ApprovalRecord): string {
  const reason = record.reason === undefined ? "" : ` — ${record.reason}`;
  const cost = record.usage === undefined ? "" : ` (cost: ${renderUsage(record.usage)})`;
  return `  ${record.toolName}: ${record.decision} by ${record.decidedBy}${reason}${cost}`;
}

function renderRecord(record: SessionRecord): string {
  switch (record.type) {
    case "header":
      return `#${record.seq} header    format=${record.formatVersion} sdk=${record.sdkMajor} created=${when(record.createdAt)}`;
    case "message":
      return `#${record.seq} message   ${record.message.role}`;
    case "usage":
      return `#${record.seq} usage     ${JSON.stringify(record.usage)}`;
    case "compaction":
      return `#${record.seq} compact   kept=${record.keptMessages} dropped=${record.droppedMessages} ${record.tokensBefore}→${record.tokensAfter} tokens`;
    case "approval":
      return `#${record.seq} approval  ${record.toolName} ${record.decision} by ${record.decidedBy}${record.reason === undefined ? "" : ` (${record.reason})`}`;
    case "meta":
      return `#${record.seq} meta      ${JSON.stringify(record.meta)}`;
    case "checkpoint":
      return `#${record.seq} checkpoint messages=${record.messages} usage=${JSON.stringify(record.usage)}`;
  }
}

export async function sessionsShow(id: string | undefined, options: SessionsOptions): Promise<string> {
  if (id === undefined) return `Usage: ${APP_NAME} sessions show <id>`;
  const { store } = open(options);

  // Records, not `get`: approvals are not messages, so the projection alone
  // cannot say who let a call through. One read answers both questions.
  const records = await store.records(id);
  if (records === null) return `No session with id "${id}".`;
  if (options.raw === true) return records.map(renderRecord).join("\n");

  const session = project(records);
  const approvals = records.filter(
    (record): record is ApprovalRecord => record.type === "approval",
  );

  return [
    `${session.id}`,
    `created ${when(session.createdAt)}, updated ${when(session.updatedAt)}`,
    `model ${describeModel(session.meta)}`,
    `${session.messages.length} messages, tokens: ${renderUsage(session.usage)}`,
    ...(approvals.length === 0
      ? []
      : ["", `${approvals.length} approval(s):`, ...approvals.map(renderApproval)]),
    "",
    ...session.messages.map((message, index) =>
      renderMessage(index, message.role, bodyOf(message.content)),
    ),
  ].join("\n");
}

export async function sessionsRemove(
  id: string | undefined,
  options: SessionsOptions,
): Promise<string> {
  if (id === undefined) return `Usage: ${APP_NAME} sessions rm <id>`;
  const { store } = open(options);
  return (await store.delete(id)) ? `Deleted ${id}.` : `No session with id "${id}".`;
}
