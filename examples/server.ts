/**
 * The agent behind a server, the screen in a browser on another domain.
 *
 * Plain `node:http` and server-sent events, so there is nothing to install:
 *
 *   POST /sessions                               → { id }
 *   GET  /sessions/:id/events                    → the conversation's events, as SSE
 *   POST /sessions/:id/prompts                   { text, attachments? } → 202
 *   POST /sessions/:id/approvals/:approvalId     { decision, reason? }
 *   POST /sessions/:id/abort                     → { recalled }
 *
 * The browser reads the events with `fetch`, not `EventSource`, which cannot
 * send the `Authorization` header.
 *
 * Run it with:  SERVER_TOKEN=… ALLOWED_ORIGIN=https://app.example bun run examples/server.ts
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  builtinToolSource,
  createAgent,
  createConversation,
  createFileSessionStore,
  createPermissionPolicy,
  createToolRegistry,
  imagesNote,
  isAgentError,
  loadConfig,
  registryFromConfig,
  toUserInput,
  type Agent,
  type ApprovalHandler,
  type ApprovalResolution,
  type Conversation,
  type SessionStore,
  type UserInput,
} from "@wraith-ai/core";

/** Images arrive as base64 in the body: a few of them at the 5 MB limit each. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

interface Live {
  chat: Conversation;
  /** Every browser tab watching this session. */
  clients: Set<ServerResponse>;
}

/**
 * Questions waiting for a click. The tool registry is shared by all sessions,
 * so each is filed under the session it came from; the browser has already
 * seen it as a `tool-approval-request` event, which goes out before the tool runs.
 */
const waiting = new Map<string, { sessionId: string; answer: (resolution: ApprovalResolution) => void }>();

export const approveFromBrowser: ApprovalHandler = (request, context) =>
  new Promise((answer) => waiting.set(request.approvalId, { sessionId: context.sessionId, answer }));

export interface ServerOptions {
  agent: Agent;
  store: SessionStore;
  /** What every request must carry as `Authorization: Bearer <token>`. */
  token: string;
  /** The front end's address, for CORS. */
  origin: string;
}

export function createAgentServer(options: ServerOptions): Server {
  const live = new Map<string, Live>();

  // A session nobody holds here yet is opened from the store: a restart, or a
  // tab that comes back, carries on where the log ends.
  const open = async (id: string): Promise<Live | undefined> => {
    const known = live.get(id);
    if (known !== undefined) return known;
    const session = await options.store.get(id);
    if (session === null) return undefined;
    const chat = createConversation({ agent: options.agent, session, store: options.store });
    const opened: Live = { chat, clients: new Set() };
    chat.subscribe((event) => {
      // `record` is the journal's copy of what other events already said, and
      // can carry images as base64: nothing a screen needs.
      if (event.type === "record") return;
      const frame = `data: ${JSON.stringify(event)}\n\n`;
      for (const client of opened.clients) client.write(frame);
    });
    live.set(id, opened);
    return opened;
  };

  return createServer((request, response) => {
    void route(request, response).catch((error: unknown) => {
      if (!response.headersSent) send(response, 500, { error: String(error) });
    });
  });

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Access-Control-Allow-Origin", options.origin);
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST");
    if (request.method === "OPTIONS") return void send(response, 204);
    // Whoever gets past this runs tools on this machine, `bash` included.
    if (!authorised(request.headers.authorization, options.token)) return void send(response, 401, { error: "unauthorised" });

    const [, first, id, action, approvalId] = (request.url ?? "").split("?")[0]?.split("/") ?? [];
    if (first !== "sessions") return void send(response, 404);

    if (request.method === "POST" && id === undefined) {
      const session = await options.store.create({ meta: { source: "server" } });
      return void send(response, 201, { id: session.id });
    }

    const session = id === undefined ? undefined : await open(id);
    if (session === undefined) return void send(response, 404, { error: "no such session" });

    if (request.method === "GET" && action === "events") {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      // Headers go out only with the first write; a quiet session would leave `fetch` waiting.
      response.write(": open\n\n");
      session.clients.add(response);
      request.on("close", () => session.clients.delete(response));
      return;
    }
    if (request.method !== "POST") return void send(response, 405);

    if (action === "prompts") {
      let input: UserInput;
      try {
        // Checked here, so a bad image is this request's 400 and not a turn that fails later.
        input = toUserInput((await readJson(request)) as Parameters<typeof toUserInput>[0]);
      } catch (error) {
        return void send(response, 400, isAgentError(error) ? { code: error.code, error: error.message } : { error: String(error) });
      }
      // A prompt typed during a turn goes into it, as in the terminal.
      void (session.chat.busy ? session.chat.steer(input) : session.chat.send(input));
      const note = input.attachments.length === 0 ? undefined : imagesNote(options.agent.model);
      return void send(response, 202, note === undefined ? {} : { note });
    }

    if (action === "approvals" && approvalId !== undefined) {
      const question = waiting.get(approvalId);
      if (question === undefined || question.sessionId !== id) return void send(response, 404);
      const body = (await readJson(request)) as { decision?: unknown; reason?: unknown };
      if (body.decision !== "approved" && body.decision !== "denied") return void send(response, 400);
      waiting.delete(approvalId);
      question.answer({ decision: body.decision, ...(typeof body.reason === "string" ? { reason: body.reason } : {}) });
      return void send(response, 204);
    }

    if (action === "abort") {
      // Recall first, or a line typed meanwhile starts the next turn the user just cancelled.
      const recalled = session.chat.recall();
      // An open question would hold the call, and the abort would wait on a click.
      for (const [key, question] of waiting) {
        if (question.sessionId !== id) continue;
        waiting.delete(key);
        question.answer({ decision: "denied", reason: "the user cancelled the turn" });
      }
      session.chat.abort();
      return void send(response, 200, { recalled });
    }

    send(response, 404);
  }
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  response.writeHead(status, body === undefined ? {} : { "Content-Type": "application/json" });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

/** Compared as hashes, so the time taken says nothing about the token. */
function authorised(header: string | undefined, token: string): boolean {
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${token}`));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function main(): Promise<void> {
  const token = process.env["SERVER_TOKEN"];
  const origin = process.env["ALLOWED_ORIGIN"];
  if (token === undefined || token.length < 32 || origin === undefined) {
    throw new Error("Set SERVER_TOKEN (32 characters or more) and ALLOWED_ORIGIN.");
  }

  const cwd = process.cwd();
  // This machine's own workspace. Repositories sent from outside are "untrusted".
  const { config, paths } = loadConfig({ cwd, project: "trusted" });
  // One operator's keys from the environment. A server for many tenants passes no `env` (the using-wraith skill, rule 33).
  const providers = registryFromConfig(config, { env: (name) => process.env[name] });
  const model = await providers.resolve(config.defaultModel);

  const tools = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd,
    policy: createPermissionPolicy(config.permissions, { cwd }),
    approval: approveFromBrowser,
    deny: config.tools.deny,
  });
  // One agent serves every session: it knows none, and each request is keyed by the session it runs.
  const agent = createAgent({ model, tools, maxSteps: config.limits.maxSteps });
  const store = createFileSessionStore({ dir: config.session.dir ?? paths.projectSessionsDir });

  const port = Number(process.env["PORT"] ?? 8787);
  createAgentServer({ agent, store, token, origin }).listen(port, () => {
    process.stdout.write(`listening on ${String(port)}\n`);
  });
}

if (import.meta.main) {
  await main();
}
