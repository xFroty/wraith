# Decisions not to reverse by accident

Each line is a decision someone could undo in good faith because the code alone does not show
why it is the way it is. The linked page has the reasoning. Reversing one is allowed; doing it
without knowing is not. When one changes, rewrite its line and its page — do not append.

## Why this project exists

Frameworks like Mastra cover most of the same ground (providers, approvals, MCP, sub-agents,
memory, workflows) and are ahead there. Wraith exists for two reasons: **a core small enough to
read in an hour and change in an afternoon**, and **distribution as one executable** without a
runtime. The product is the seams, not the feature count: a subsystem lands when something in
the code needs it.

## Architecture

- We own the tool loop; tools go to the model without `execute`. Fallback named: the SDK loop
  with a wrapped `execute`, changing only `agent/loop.ts`. → [overview](./overview.md)
- Core never prints, exits or reads `process.env` outside `config/load.ts`. → [overview](./overview.md)
- The loop produces session records and stores nothing. → [sessions](./sessions.md)
- A session backend keeps records and never reads one; `seq`, dates, totals and checkpoints
  belong to `createSessionStore`. → [sessions](./sessions.md)
- A host that stops reading `run()` ends the run, request and tools included. → [overview](./overview.md)
- `AgentEvent` only grows; renderers ignore unknown types. → [overview](./overview.md)
- Core exports what hosts and replacement parts need, not its own helpers. → [overview](./overview.md)
- `maxSteps` is the loop's own limit; `stopWhen` holds only the host's condition. → [overview](./overview.md)
- No description field on `tool-call` until a consumer without tool access exists. → [cli](./cli.md)
- The conversation object hides no host decisions. → [conversation](./conversation.md)
- A conversation writes each record before the run goes on and keeps in memory only what it
  wrote; a write that fails ends the run. → [conversation](./conversation.md)

## Permissions

- The strictest matching rule wins; a `deny` carries no exception. → [approvals](./approvals.md)
- A path outside the workspace and the host's roots is a deny nothing overrides. → [approvals](./approvals.md)
- A denial returns to the model as the tool result. → [approvals](./approvals.md)
- An approval handler returning `undefined` is "no answer", not "no". → [approvals](./approvals.md)
- A classifier denial ends the chain; a human is asked after 3 in a row or 20 in total. → [approvals](./approvals.md)
- "Don't ask about my edits" is `workspaceWrites`, not the classifier's `decides`. → [approvals](./approvals.md)
- The classifier never sees the agent's prose, reasoning or tool results. → [approvals](./approvals.md)
- No "search is always allowed" exception in auto mode. → [approvals](./approvals.md)
- The approval mode (`ask` | `auto` | `yolo`) stays in the host. → [approvals](./approvals.md)
- Session rules are appended to file rules, never replace them. → [approvals](./approvals.md)

## Configuration and keys

- `loadConfig` requires an explicit trust decision; there is no default. → [configuration](./configuration.md)
- Project files and a workspace `.env` can never enable `yolo`, the classifier, or move `WRAITH_HOME`. → [configuration](./configuration.md)
- The home directory is never a project. → [configuration](./configuration.md)
- Sessions and trust are keyed by the repository, not the directory. → [configuration](./configuration.md)
- API keys: environment first, deliberately (Codex does the opposite). We report the source; we do not ask. → [configuration](./configuration.md)
- The binary reads no `.env` or `bunfig.toml` from the working directory. → [build](./build.md)
- `key set` stores a key; `login` signs in. → [cli](./cli.md)
- Settings written from the app go to the personal layer, never the team file by default. → [configuration](./configuration.md)
- A project's kinds of agent are settings: asked about, and withheld from an untrusted project. Their header is `key: value` lines, not YAML, and an unknown key is refused. → [configuration](./configuration.md)
- AGENTS.md goes to the model as a host message, never in the system prompt, and a project's only when it is trusted. → [configuration](./configuration.md#agentsmd)

## Models, cache and cost

- No model id in the code. → [providers](./providers.md)
- Providers and models are values; the core's index loads no vendor SDK, a registry loads one
  on first use. → [providers](./providers.md)
- Choosing a model writes the user's default, never the project's. → [providers](./providers.md)
- The capability catalog never gates; unknown is not "no". → [providers](./providers.md)
- Images stay base64 in the message they arrived in, one form for every vendor; a vendor's
  form, and the line for a model the catalog says takes none, are made per request and never
  written. Checked on entry, not resized. → [providers](./providers.md#images)
- The system prompt is frozen per session; nothing that changes goes into it. → [providers](./providers.md)
- The cache routing key travels with each request, never on the model or the provider client. → [providers](./providers.md)
- The bill prices `noCacheTokens`, never `inputTokens`. → [providers](./providers.md)
- Cost is frozen when recorded; reading only sums. → [providers](./providers.md)
- Prices from config beat the catalog. No price is not zero. → [providers](./providers.md)
- Only the model carries a window, prices or catalog facts; agents and side models take none of their own. → [providers](./providers.md)
- OpenRouter's upstream cost is added only for BYOK accounts. → [providers](./providers.md)
- The Codex context window is kept by hand, per model. → [providers](./providers.md)
- A ChatGPT subscription serves one person; no multi-user server on it. → [providers](./providers.md)

## Tools

- Writes never run in parallel, even when allowed; approvals are asked one at a time. → [tools](./tools.md)
- No cancelling sibling calls when one fails; no tools starting mid-stream; no concurrency knob. → [tools](./tools.md)
- Oversized output: the tail comes back, the whole goes to a file; the tool writes it, not the registry. → [tools](./tools.md)
- `bash` is bash on every platform; install directories are never guessed. → [tools](./tools.md)
- The `bash` description names no Windows shell, neither as a ban nor as an option. → [tools](./tools.md)
- A missing `rg` is an error, never a silent slower replacement. → [tools](./tools.md)
- Search does not go through the model's provider; fetch has no summarising model. → [tools](./tools.md)
- MCP tools stay off the model's tool list, behind `search_tools` and `call_tool` (not `tool_search`). → [tools](./tools.md)
- An MCP server never starts a sign-in or registers a client by itself; the host calls `signIn` and opens the page. → [tools](./tools.md)
- A command backgrounding itself with `&` is refused; a line typed during a turn steers; Esc recalls before it aborts. → [conversation](./conversation.md)
- `task_wait` waits and never reads; there is still no tool to poll a task's output. → [conversation](./conversation.md)
- Starting an agent never blocks: its report is a task's ending, through the inbox. → [conversation](./conversation.md)
- An agent started by an agent never wakes by itself, starts no agents, and gets its task as a host message. → [conversation](./conversation.md)
- An agent's tools are a scope of its parent's registry, never a second registry: one policy, one queue of questions. → [tools](./tools.md)
- An agent's session is kept beside its parent's log and is never listed as a session. → [conversation](./conversation.md)
- Processes are stopped by the PIDs we started, never by pattern. → [conversation](./conversation.md)

## Front ends

- Full screen is the default and is one row shorter than the terminal; full repaints, not incremental. → [tui](./tui.md)
- We implement selection; terminal selection copies chrome. → [tui](./tui.md)
- The transcript shows what the stream showed; replay shares the stream's renderers. → [cli](./cli.md)
- Markdown streams by blocks, shown up to the last newline. → [cli](./cli.md)

## Considered and dropped

- Steering the model towards `glob`/`read_file` instead of `find`/`cat` in the prompt.
- Throttling mouse-wheel events.
- Asking again when a trusted project's config changes.
- Our own `.env` parser.
