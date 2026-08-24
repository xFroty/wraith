import { APP_NAME, type SessionRecord, loadConfig } from "@wraith-ai/core";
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

export async function sessionsList(options: SessionsOptions): Promise<string> {
  const { store, dir } = open(options);
  const sessions = await store.list();

  if (sessions.length === 0) {
    return [`No sessions yet for this project.`, `Looked in: ${dir}`].join("\n");
  }

  return [
    `${sessions.length} session(s) in ${dir}`,
    "",
    ...sessions.map(
      (session) =>
        `  ${session.id.padEnd(24)} ${when(session.updatedAt)}  ${String(session.messageCount).padStart(4)} messages`,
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
    case "meta":
      return `#${record.seq} meta      ${JSON.stringify(record.meta)}`;
    case "checkpoint":
      return `#${record.seq} checkpoint messages=${record.messages} usage=${JSON.stringify(record.usage)}`;
  }
}

export async function sessionsShow(id: string | undefined, options: SessionsOptions): Promise<string> {
  if (id === undefined) return `Usage: ${APP_NAME} sessions show <id>`;
  const { store } = open(options);

  if (options.raw === true) {
    const records = await store.records(id);
    if (records === null) return `No session with id "${id}".`;
    return records.map(renderRecord).join("\n");
  }

  const session = await store.get(id);
  if (session === null) return `No session with id "${id}".`;

  return [
    `${session.id}`,
    `created ${when(session.createdAt)}, updated ${when(session.updatedAt)}`,
    `${session.messages.length} messages, usage ${JSON.stringify(session.usage)}`,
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
