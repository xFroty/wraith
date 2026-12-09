import {
  APP_NAME,
  type SessionRecord,
  builtinTools,
  describeTools,
  project,
  webTools,
} from "@wraith-ai/core";
import {
  costLine,
  formatApproval,
  formatMessage,
  formatModelIdentity,
  formatRecord,
  formatSessionRow,
  timestamp,
  usageLine,
} from "@wraith-ai/ui-kit";
import { loadHostConfig } from "../host-config";
import { openSessionStore, sessionDirOf } from "../store";
import type { Scope } from "../trust";

/**
 * Sessions, seen from the outside: listing, reading and removing them.
 *
 * Every line here is rendered by `ui-kit`, not by this file, and the TUI uses
 * the same formatters. A second copy here would drift from them.
 */

/**
 * Describes the tool calls in stored sessions. A stored session has no
 * registry, so this covers `builtinTools` and `webTools`; any other name, such
 * as an MCP tool, shows its raw arguments.
 */
const storedCallNames = describeTools(
  [...builtinTools, ...webTools].map((tool) => ({ name: tool.name, tool })),
);

export interface SessionsOptions extends Scope {
  /** Print the record log instead of the conversation. */
  raw?: boolean;
  /** Show only sessions started this way — "run", "chat" or "rpc". */
  source?: string;
}

function open(options: SessionsOptions) {
  const { config, paths } = loadHostConfig({ cwd: options.cwd, project: options.project });
  return {
    store: openSessionStore(config, paths),
    dir: config.session.store === "memory" ? "(memory)" : sessionDirOf(config, paths),
  };
}

/**
 * Everything by default, with a column saying where each session came from.
 *
 * Unlike `--continue`, this does not filter by kind: a listing that hides rows
 * makes a session look lost.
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

  // Title, model and spend come off the checkpoint, so this reads the first and
  // last few kilobytes of each file rather than parsing whole histories.
  return [
    `${String(sessions.length)} session(s) in ${dir}`,
    "",
    ...sessions.map((session) => formatSessionRow(session)),
    "",
    `run "${APP_NAME} sessions show <id>" to read one`,
  ].join("\n");
}

type ApprovalRecord = Extract<SessionRecord, { type: "approval" }>;

export async function sessionsShow(
  id: string | undefined,
  options: SessionsOptions,
): Promise<string> {
  if (id === undefined) return `Usage: ${APP_NAME} sessions show <id>`;
  const { store } = open(options);

  // Records, not `get`: approvals are not messages, so the projection alone
  // cannot say who let a call through. One read answers both questions.
  const records = await store.records(id);
  if (records === null) return `No session with id "${id}".`;
  if (options.raw === true) return records.map((record) => formatRecord(record)).join("\n");

  const session = project(records);
  const approvals = records.filter(
    (record): record is ApprovalRecord => record.type === "approval",
  );
  // Diffs are not in messages, only beside them, so the listing looks them up.
  const changes = new Map(
    records.flatMap((record) =>
      record.type === "change" ? [[record.toolCallId, record.change] as const] : [],
    ),
  );

  return [
    `${session.id}`,
    `created ${timestamp(session.createdAt)}, updated ${timestamp(session.updatedAt)}`,
    `model ${formatModelIdentity(session.meta)}`,
    `${String(session.messages.length)} messages, tokens: ${usageLine(session.usage)}`,
    `cost ${costLine(session.usage)}`,
    ...(approvals.length === 0
      ? []
      : [
          "",
          `${String(approvals.length)} approval(s):`,
          ...approvals.map((record) => `  ${formatApproval(record)}`),
        ]),
    "",
    ...session.messages.flatMap((message, index) => [
      ...formatMessage(message, { index, tools: storedCallNames, changes }),
      "",
    ]),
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
