/**
 * Every failure the core raises is an AgentError with a stable `code`.
 * Front ends branch on the code, never on the message text, so messages stay
 * free to change without breaking a UI.
 */

export type AgentErrorCode =
  | "config/invalid"
  | "config/unreadable"
  | "config/missing-api-key"
  | "config/not-signed-in"
  | "provider/unknown"
  | "provider/load-failed"
  | "provider/unauthorized"
  | "provider/rate-limited"
  | "provider/unsupported-parameter"
  | "provider/request-failed"
  | "model/unknown-alias"
  | "model/not-configured"
  | "run/aborted"
  | "run/nothing-to-run"
  | "compaction/unknown-window"
  | "compaction/truncated"
  | "conversation/busy"
  | "conversation/no-agent"
  | "attachment/invalid"
  | "attachment/unsupported-type"
  | "attachment/too-large"
  | "session/not-found"
  | "session/exists"
  | "session/concurrent-write"
  | "session/corrupt"
  | "session/unsupported-version"
  | "tool/not-found"
  | "tool/duplicate-name"
  | "tool/invalid-input"
  | "tool/denied"
  | "tool/timeout"
  | "tool/path-escape"
  | "tool/too-large"
  | "tool/binary-file"
  | "tool/missing-binary"
  | "tool/unknown-task"
  | "tool/task-running"
  | "tool/failed"
  | "mcp/unavailable"
  | "mcp/tool-error"
  | "mcp/needs-sign-in"
  | "mcp/sign-in-failed";

export interface AgentErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

export class AgentError extends Error {
  override readonly name = "AgentError";
  readonly code: AgentErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: AgentErrorCode, message: string, options: AgentErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.code = code;
    this.details = options.details ?? {};
  }
}

export function isAgentError(value: unknown): value is AgentError {
  return value instanceof AgentError;
}

/** JSON-safe shape carried by events and printed by front ends. */
export interface SerializedError {
  code: AgentErrorCode | "unknown";
  message: string;
  details: Record<string, unknown>;
}

export function serializeError(value: unknown): SerializedError {
  if (isAgentError(value)) {
    return { code: value.code, message: value.message, details: value.details };
  }
  if (value instanceof Error) {
    return { code: "unknown", message: value.message, details: {} };
  }
  return { code: "unknown", message: typeof value === "string" ? value : JSON.stringify(value), details: {} };
}
