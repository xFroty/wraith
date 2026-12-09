---
name: using-wraith
description: Rules and working code for building on Wraith, the TypeScript agent library (@wraith-ai/core, @wraith-ai/agents, @wraith-ai/testing). Use when writing, reviewing or debugging code that imports @wraith-ai/*, such as createCodingAgent, createAgent, createConversation, tools, permissions and approval handlers, sessions, providers, MCP or sub-agents.
---

# Using Wraith

These are the rules for code built on `@wraith-ai/core` and `@wraith-ai/agents`
that the types do not show, with code that compiles. Read the part you need
before writing code against the library.

## Read the source, not your memory

This skill gives the rules the types cannot show. For everything else, read the
code. It is the only thing guaranteed to match the version you have.

- **Installed packages ship their TypeScript.** `node_modules/@wraith-ai/core/src/`,
  `.../agents/src/` and `.../testing/src/` hold the code as written. The
  declarations in `dist/*.d.mts` carry every doc comment, and their source maps
  lead "go to definition" into `src/`. Read there first: it is the version you
  installed.
- **The repository** is <https://github.com/xFroty/wraith>. `examples/` holds
  compiled programs for every topic below, and `docs/internals/` explains why
  things are the way they are. Read the tag that matches your installed
  version (`v<version>`), not `main`.
- **Public API is what `@wraith-ai/core` exports**, from `src/index.ts`, plus
  the subpaths `@wraith-ai/core/providers/*` and `@wraith-ai/core/snapshot`.
  Never import from a file inside the package.
- **When this skill and the code disagree, the code wins.** Say so rather than
  writing code to match the guide.

## What it is, and what it is not

A library for agents that work with tools: a tool loop you own, a permission
policy, sessions kept as an append-only journal, any model, and a typed event
stream. It has no terminal in it. Hosts print, render or stream its events.

It has **no** memory, RAG, embeddings, workflows, graphs, evals or tracing. Do not
look for them and do not invent them: build them above the core. It has an MCP
client, background tasks and sub-agents.

It runs on Node 22+ and Bun: CLIs, servers, workers, editor extensions. It does
not run on an Edge runtime. Runs last minutes and the file tools need `node:fs`,
so put the agent on Node and only the HTTP layer at the edge.

## A coding agent in one call

`@wraith-ai/agents` puts the core's pieces together. `createCodingAgent` is the
agent the `wraith` command runs, minus the terminal: file, shell and web tools,
background tasks, sub-agents, MCP servers the config names, compaction and an
approval mode.

```ts
import { createCodingAgent } from "@wraith-ai/agents";
import { openrouter } from "@wraith-ai/core/providers/openrouter";

const model = openrouter({ apiKey: process.env.OPENROUTER_API_KEY ?? "" }).model("anthropic/claude-haiku-5.5", {
  settings: { reasoning: "low" },
});

const agent = await createCodingAgent({
  cwd: "/work/repo",               // where the tools act
  model,                           // or "openrouter:vendor/model", or a profile name
  mode: "ask",                     // "ask" | "auto" | "yolo"; absent: what the config says, else "ask"
  approve: async () => "denied",    // absent: nobody is asked, and the call is refused
  sessions: "/var/agent/sessions", // absent: nothing is written; gone at close()
  config: "remembered",            // absent: no file is read at all
});

agent.conversation.subscribe((event) => {
  if (event.type === "text-delta") process.stdout.write(event.text);
});
await agent.conversation.send("make the failing test pass");
await agent.close();
```

It returns:
- `conversation`
- `model` and `mode`
- `setModel()`
- `tools` and `subagents`
- `mcp`, when the config names servers
- `providers`
- `instructions` (the AGENTS.md files it sent)
- `skipped`
- `close()`

`examples/coding-agent.ts` is a whole program.

The rules the types do not show:

- **`config` decides what is read, and without it nothing is.**
  - **Absent:** the schema's defaults with `overrides` on top. No config file,
    no `credentials.json`, no `WRAITH_*` variable. Provider keys still come
    from `env` (default `process.env`).
  - **Given:** the user's files and variables, and a project's as it says:
    `"trusted"`, `"untrusted"`, `"remembered"` (what `wraith trust` stored;
    nothing stored means untrusted), or a function asked when the project
    brings anything.
  - A project can never turn on `yolo` or `auto`.
- **Precedence:** an option, then `overrides`, then files and variables, then the
  preset's defaults.
- **Keys** come first from `env` (`<PROVIDER>_API_KEY`, or the provider's
  `apiKeyEnv`), then from `providers.<name>.apiKey` (from `overrides`, or from
  `credentials.json` when `config` is given). A `Model` you built with a key
  carries its own key and asks nothing.
- **Effort lives in the model**: `.model(id, { settings: { reasoning } })`, or
  `reasoning` in a profile. To change it between turns, see "Models and effort".
- **`setModel()` switches the model for the next turn.** It takes what `model`
  takes: a profile, `"provider:model"`, a bare id when the config has one
  provider, or a `Model`. A name it cannot resolve throws and changes nothing.
  The conversation, its tasks and its sub-agents stay. Sub-agents started
  afterwards follow, and so do the compactor and the classifier when the config
  gives them no model of their own. They all read the conversation's agent, so
  a switch through `conversation.use()` is followed the same way.
- **`sessions` is a directory or a `SessionStore`.**
  - A relative directory is relative to the process's working directory, not
    to `cwd`.
  - `session: "<id>"` resumes one from it. An unknown id is
    `session/not-found`; `session` without `sessions` is `config/invalid`.
- **`yolo` asks nobody, but a `deny` rule still holds.** `auto` puts the
  classifier before `approve`.
- **`system` replaces the role only.** The environment block and the tool-policy
  guidance are always added after it.
- **AGENTS.md comes with `config`.** The user's `~/.wraith/AGENTS.md` and a
  trusted project's, from its root down to `cwd`, go to the model as a message
  before the first prompt, never into the system prompt.
- **`skipped` is where silence would otherwise be.** It lists:
  - project settings that were not loaded;
  - instruction files cut at `instructions.maxBytes`;
  - agent files that gave no agent;
  - `wraith` settings the preset does not use.

  Show it.
- **Scratch files and task logs live in the OS temp directory, per session.**
  `close()` removes them.
- **The `grep` tool needs ripgrep** on `PATH` or at `tools.ripgrepPath`; the
  package carries no copy. On Windows, the `bash` tool needs Git for Windows,
  and finds its bash through `git`.
- **Sub-agents' events are on `agent.subagents.subscribe`**, not on the
  conversation's.

## Lower down: the core itself

Use the core directly when the preset does not fit: your own tools, a server
that keeps sessions itself, or another kind of agent.

```ts
import {
  builtinToolSource,
  createAgent,
  createConversation,
  createFileSessionStore,
  createPermissionPolicy,
  createToolRegistry,
  defineTool,
} from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";
import { z } from "zod";

const cwd = process.cwd();
const model = openrouter({ apiKey: process.env.OPENROUTER_API_KEY ?? "" }).model("anthropic/claude-haiku-5.5");

// A tool returns data. It never prints, never talks to the model, never checks permissions.
const countWords = defineTool({
  name: "count_words",
  description: "Count the words in a piece of text.",
  danger: "safe",
  inputSchema: z.object({ text: z.string() }),
  execute: async (input) => ({ words: input.text.split(/\s+/).length }),
});

const tools = await createToolRegistry({
  tools: [builtinToolSource(), countWords], // tools and sources of them, mixed
  cwd,
  policy: createPermissionPolicy({ mode: "ask", rules: [] }, { cwd }),
  approval: async (request) => (request.danger === "read" ? "approved" : "denied"),
});

const chat = createConversation({
  agent: createAgent({ model, tools }),
  store: createFileSessionStore({ dir: ".sessions" }), // leave out: nothing is written
});
chat.subscribe((event) => {
  if (event.type === "text-delta") process.stdout.write(event.text);
});
await chat.send("count the words in README.md");
await chat.close();
await tools.close();
```

What each piece does:
- `createAgent` only gathers the configuration: model, tools, limits and the
  system prompt. One agent can serve any number of sessions.
- `createConversation` runs the turns of one session. It writes each record
  before the next, queues prompts sent while busy, and takes `steer()` for a
  line typed mid-turn.
- Without a conversation, `run(agent, { session, prompt })` is one turn as an
  event stream (`examples/full-control.ts`).

## Rules

Each of these compiles either way. Only one way works.

### The loop and its events

1. **Tools go to the model without `execute`.** The registry runs them on our
   side; that is what makes approval possible. Never hand a tool with `execute`
   to the AI SDK yourself.
2. **Every event is plain JSON, and new types will appear.** A renderer needs a
   `default:` case.
3. **Branch on `AgentError.code`, never on the message.** Codes are stable.
   Messages name no command, so the hint is yours to add.
4. **Leaving `for await` early ends the run.** `break`, `return` or a throw
   aborts the model's request and stops running tools. A hand-driven
   `stream.next()` loop must call `stream.return()` in a `finally`.
5. **The return value of `run()` says how it ended.** What it added to the
   session is in its `record` events.
6. **Want only the answer? Read `run-finish.text`.** It holds the last step's
   text. A cancelled or failed run sends no `run-finish`.
7. **Call `stopRunningProcesses()` on every way out of your process.** The core
   hooks no exit handler, and a `bash` child can outlive its parent.

### Permissions and approvals

8. **The policy answers `allow`, `ask` or `deny`, with a `reason`.** Only `ask`
   reaches the `ApprovalHandler`, which answers `"approved"` or `"denied"`.
   `deny` never reaches it, so no approval can lift a `deny`.
9. **A refusal is the tool's result, not an exception.** The model is told and
   takes another route. Never throw to block a call, and never check
   permissions inside `execute`. Declare `danger` and `resources` instead.
10. **`undefined` from a handler means "I am not answering".** It is not a
    refusal. Return it for a timeout or an answer you could not parse, and
    compose handlers with `chainApproval`. With nobody left to answer, the call
    is refused as `unattended`.
11. **An automatic handler says who it is:**
    `{ decision, decidedBy: "classifier", reason }`. A bare `"denied"` is
    logged as a person's refusal with no reason.
12. **The strictest rule wins:** `deny` beats `ask`, which beats `allow`. Write
    an exception as a tighter `deny`, not a narrower `allow`.
13. **Command rules are matched per sub-command.** `git *` does not allow
    `git status && rm -rf src`. `$(…)`, `$VAR`, redirection, `sudo` and `xargs`
    lower a rule's `allow` to `ask`. An allowlist is a filter, not a sandbox.
14. **"Stop asking about my edits" is `permissions.workspaceWrites: "allow"`.**
    The classifier is not the way. Writes outside the workspace stay denied.
15. **The classifier only narrows what reaches a person.** It judges the user's
    messages and the agent's calls, never tool results. When unsure, it passes
    the question on (or refuses, with `onUnsure: "deny"`). After 3 refusals in a
    row, or 20 in a session, it hands over to a person. It stays silent on a
    question that came from an `ask` rule somebody wrote.
16. **A mode the user can switch mid-turn has to be read per call.** Do not
    rebuild the agent for it: a rebuild closes the registry the turn is using.
    `createLayeredPolicy` takes rules granted during a session ("always allow
    this") and adds them to the config's, never replacing them.
    See `examples/approval-modes.ts`.
17. **Approval questions are asked one at a time.** A screen needs one modal card.
    If you cancel a turn while a card is open, refuse the card too.
18. **The handler's second argument says who asks.** `context` holds the
    `sessionId` and `runId` of the run that asks, and its `messages`. A
    sub-agent asks through the same handler with its own session's id, so a
    card can name it:

    ```ts
    let agent: CodingAgent | undefined;
    const approve: ApprovalHandler = async (request, context) => {
      const sub = agent?.subagents.list().find((one) => one.sessionId === context.sessionId);
      return askOnSlack(sub === undefined ? request.summary : `${sub.agent}: ${request.summary}`);
    };
    agent = await createCodingAgent({ cwd, model, approve });
    ```

### Sessions and history

18. **Write every `record` event before pulling the next one.** If you drive
    `run()` yourself, apply each record to your copy only after the write
    succeeds: `session = applyRecords(session, [record])`. Applied first, a
    failed write leaves memory ahead of the log. `createConversation` does all
    of this for you.
19. **Never `store.append` to a session a conversation holds.** Use
    `chat.append(records)`. While a run is busy it refuses anything that changes
    the history.
20. **A session store writes by `append` only; there is no `save`.** For another
    database, write a `SessionBackend` for `createSessionStore`, and test it with
    `sessionBackendContract` from `@wraith-ai/testing`. Give `createSubagents`
    the conversation's store: an agent's session goes into it with a `parent`,
    which `list()` leaves out and `delete` takes along. The backend does
    nothing for it.
21. **History only grows at the end.** Never insert, reorder or rewrite earlier
    messages. Keep the `providerOptions.turn` stamps on stored answers.
22. **A resumed session continues with what it ran on:
    `resumeModel(config, session)`.** It gives the model reference and the
    effort together.
23. **Two processes must not write one session.** A file store notices with
    `session/concurrent-write` only once it has written to that session itself.
24. **Compaction needs a known context window, the run's.** `createCompactor({
    model })` takes only who summarises (absent: the run's own model); the loop
    passes the run's model, with its window, with each history. With no window there is no
    compaction rather than a guessed one, and the run says so once with
    `compaction-failed`. A summariser too small for the transcript is skipped
    for the run's model, and the `compaction` event's `fellBack` says so. A
    summary cut off at its output limit is refused (`compaction/truncated`) and
    the history is kept; a host calling `compactNow` itself records
    `compactionSpend(error)` as usage, since the call was paid for.

### Prompt cache and cost

25. **Nothing that changes goes into the system prompt.** Dates, counters and
    AGENTS.md all stay out: the loop sends instructions and the MCP tool list as
    messages. A resumed session reuses the system prompt it was sent.
26. **Read `cacheReadTokens` to see whether caching works.** A miss raises no
    error.
27. **Bill `noCacheTokens`, never `inputTokens`**, which includes cache reads.
    Cost is fixed when recorded. A model with no price has no `costMicros`:
    show `—`, never `$0.00`.
28. **Measure context fullness with `contextUsage()`, against the compaction
    threshold.** No window means no meter.
29. **Give side models their own cache key.** For the classifier and the titler:
    `cacheKey: \`classifier:${session.id}\``. `resolveAuxiliaryModel` turns
    `"inherit"` into the run's model.

### Models and effort

30. **Never hard-code a model id in a library.** Take it from configuration or
    from your user. `providers.resolve()` is async; `provider.model(id)` is not.
31. **A bare AI SDK model runs, but brings nothing.** It has no prices, no
    window and no cache fields. `fromAiSdk(name, sdk)` turns any AI SDK provider
    into one that brings them.
32. **Effort is the model's `settings.reasoning`.** To change it, give the
    conversation the same agent with the same model at another effort:
    `chat.use({ ...chat.agent!, model: sameModelAtHighEffort })`. It applies
    from the next turn, never mid-turn. On models listed in
    `TURN_EFFORT_MODELS`, the change keeps the prompt cache. Another model goes
    the same way; its prices and window come with it, since an agent has none
    of its own.
33. **Leave `env` out of `registryFromConfig` on a multi-tenant server.** One
    stray `OPENROUTER_API_KEY` on the host would serve every tenant. Put each
    tenant's key in `providers.<name>.apiKey`.
34. **`openai-codex` runs on one person's ChatGPT subscription.** It needs a
    `credentials` store, and must never back a server for others.

### Tools

35. **Every path goes through `resolveInWorkspace(context, path)`.** Pass `"write"`
    as the third argument when writing. A directory outside `cwd` is opened by
    passing the same `roots` to the policy and to the registry.
36. **`bash` is bash on every platform.** On Windows it is Git Bash, found
    through `git`; set `tools.bashPath` to override.
37. **Give the registry a `resultsDir`.** Output too big to return then goes to a
    file the model can read, instead of being cut.
38. **The web tools are a source of their own, `webToolSource()`.** Search
    defaults to Exa's free quota; pass `exaApiKey` to lift it. `web_fetch`
    refuses localhost and private networks in every mode. A rule's `domain`
    matches the host the address names.
39. **Mark a tool `parallel: true` only if two calls of it can run at once.**
    Writes never run in parallel by default, and a call that asks a person
    always runs alone.
40. **A tool of yours goes to the background with `background: true`.** Then one
    inbox, made first, goes to `createTaskRegistry`, `createToolRegistry`
    (`tasks`) and `createConversation`. With two inboxes, results never
    arrive. See `examples/background-tasks.ts`.
41. **On the way out, close in order:** `subagents.close()`, then `tasks.close()`,
    then `chat.close()`, then `mcp.close()`.

### MCP, sub-agents, images

42. **MCP: `createMcpServers(servers, { cwd, env })`, once per process.**
    - `mcp.toolSource()` goes into each registry.
    - Its tools reach the model through `search_tools` and `call_tool`, named in
      a message.
    - If you wrap the registry's runner, pass `onDemandTools` on, or the model
      never hears of them.
    - Rules name the real tool: `mcp__server__*`.
43. **Sub-agents: `createSubagents({ agents, model })`.** Its `toolSource()`
    needs `tasks` too. Each sub-agent works with a narrower view of your registry,
    so your policy and your approval handler cover it. Its spend is already in
    the parent session's totals.
44. **Images go in as `{ text, attachments }`.** Use `imageFromBytes(bytes)`.
    `imagesNote(model)` says when the catalog thinks the model takes none. A tool
    returns an image with `context.attach(image)`.

### Configuration, for hosts that read files

45. **`loadConfig` requires `project: "trusted" | "untrusted"`; there is no
    default.** A repository's `.wraith/` and `.env` can point the agent at a
    program and your keys at a server. Show `loaded.ignored`.
46. **Your own settings go in the same files through `loadConfig({ extend })`.**
    A key nobody declared is not applied and comes back in `loaded.ignored`:
    show it, or a misspelled setting silently does nothing.
47. **Another product name: `defineApp({ name })`.** It changes `.wraith/`,
    `~/.wraith/` and `WRAITH_*` everywhere.

## Examples

Each is a compiled program in `examples/`:

| Topic | File |
| --- | --- |
| the preset | `coding-agent.ts` |
| many turns, a mode switch, titles | `chat-loop.ts` |
| bare `run()`, everything by hand | `full-control.ts` |
| a tool of your own | `custom-tool.ts` |
| approval handlers and the classifier | `minimal-approval.ts`, `custom-approval.ts`, `approval-modes.ts` |
| resuming a session | `session-resume.ts` |
| cost and context in a status bar | `cost-and-context.ts` |
| an HTTP server | `server.ts` |
| background tasks | `background-tasks.ts` |
| sub-agents | `subagents.ts` |
| MCP, and MCP sign-in | `mcp.ts`, `mcp-sign-in.ts` |
| web tools, roots, a results directory | `web-and-roots.ts` |
| images | `images.ts` |
| asking about project trust | `project-trust.ts` |
| your own product name | `custom-app-name.ts` |
| driving the CLI from another language | `cli-stream.ts`, `cli-rpc.ts` |

## Driving the CLI instead

From another language, `wraith run --json` writes one `AgentEvent` per line.

```bash
wraith run "add a test for parseArgs" --json
wraith run "and now fix it" --session <id>     # the id is in run-start; pin it in scripts
```

- **Exit codes:** `0` done, `1` failed (worth a retry), `2` wrong invocation or
  config (do not retry), `130` interrupted.
- **Without a terminal, nobody can approve anything** and nobody can trust the
  project. Give the run a policy that allows what it needs, or `--yolo`, and
  `--trust` for a project's own settings.

To hold one conversation and answer the questions yourself, use `wraith rpc`:
commands go in on stdin, events and a `response` to each command come out on
stdout, all as JSON lines.

```jsonl
{"id":1,"type":"prompt","text":"add a test for parseArgs"}
{"type":"approval","approvalId":"<from tool-approval-request>","decision":"approved"}
{"type":"steer","text":"use bun:test"}
{"type":"abort"}
```

- The first line out is `{"type":"ready","sessionId":…}`; `--session <id>`
  continues that conversation in a later process.
- A `response` says whether the command was taken (`ok`, `error.code`), not how
  the turn went: that comes as `turn-end` or `turn-error`.
- Closing stdin cancels the turn and ends the process; a question still open is
  recorded as unanswered (`unattended`), not as yours.
- **`wraith doctor` exits `2` when something is missing.**

## Antipatterns

- **Expecting compaction without a window.** `openrouter()`, `openaiCodex()`
  and their types in `registryFromConfig` read the catalog bundled at build
  time; `openaiCompatible()` knows no window, so nothing compacts until the
  provider rejects the request. Give a local model `.model(id, { contextLimit })`
  or `contextLimit` in its config profile. A model newer than the build is
  unknown too: for config, wire `createModelsDevCapabilities`, which is what the
  preset does.
- **Calling `capabilities.refresh()` on every start.** It goes to the network.
  `load()` only reads storage.
- **Retrying a denied call.** The result says "Do not retry". If you replace
  the system prompt, keep `TOOL_POLICY_GUIDANCE` in it.
- **Treating the command allowlist as a sandbox** (rule 13).
- **A second list of the same fields** (usage, record types, settings) in your
  own code. Ask the function that owns it: `registry.keyOrigin`,
  `contextUsage`, `applyRecords`.
