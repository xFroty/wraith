# Using Wraith

A single file you can drop next to `CLAUDE.md` in a project that depends on
`@wraith-ai/core`. It is written for an agent that has to produce working code on
the first try, so every snippet is complete and every rule is stated outright.

Sections grow with the milestones that make them true. What is here is true
today.

---

## 1. What it is, and what it is not

Wraith is a small core for building an AI agent: a provider registry, a tool
loop, a tool registry with a permission policy, and a typed event stream. It is
a library. It has no opinion about your terminal, your server or your UI.

**It is:**

- multi-provider — a provider is a value: made in code (`openrouter({ apiKey })`)
  or declared in configuration and resolved by name
- a tool loop you own — tools reach the model without an `execute` function, so
  execution, approval and history stay on your side
- a permission policy — allow / ask / deny, with rules on tool names, path globs,
  command globs and web hosts
- an event stream — `AsyncGenerator<AgentEvent, RunResult>`, every event plain
  JSON, so the same run drives a terminal, an SSE endpoint or a log file

**It is not** (do not look for these, and do not invent them):

- memory, RAG or embeddings
- workflows, graphs or state machines
- evaluations, tracing or observability

If you need one of those, build it above the core. The core will not grow it for
you. An MCP client (rules 76–80) and agents that start agents (rules 87–93) are
in it.

**Where it runs:** any Node host — a CLI, a Next.js Route Handler on the Node
runtime, Express, a worker, a VS Code extension. Not an Edge runtime: an agent
run lasts minutes and the file tools need `node:fs`. Put the agent on Node and
only the HTTP layer on the edge.

### A coding agent in one call

`@wraith-ai/agents` puts the core's blocks together for one kind of work.
`createCodingAgent` is the agent `wraith` runs, minus the terminal: the file,
shell and web tools, background tasks, agents it can start, MCP servers the
config names, compaction when the model's window is known, and a mode.

```ts
import { createCodingAgent } from "@wraith-ai/agents";

const agent = await createCodingAgent({
  cwd: "/work/repo",
  model: "openrouter:vendor/model", // or a Model value, or absent: the config's default
  mode: "ask",                      // "ask" | "auto" | "yolo"; absent: what the config says
  approve: async (request) => "denied", // absent: nobody is asked, the call is refused
  config: "remembered",             // absent: no file is read; see below
  sessions: "/var/agent/sessions",  // absent: in memory
});

agent.conversation.subscribe((event) => {
  if (event.type === "text-delta") process.stdout.write(event.text);
});
await agent.conversation.send("make the failing test pass");
await agent.close();
```

What it returns: `conversation` (section 6), the `model`, the `mode` it runs
in, the `tools` registry, `subagents`, `mcp` when the config names servers,
`providers` (the registry a name in `model` was looked up in), `instructions`
(the AGENTS.md files it was given), `skipped`, and `close()`. `examples/coding-agent.ts` is a whole program.

The rules that are not obvious from the types:

- **`config` decides what is read, and nothing is read without it.** Absent:
  the config is the schema's defaults with `overrides` on top; no file, no
  `credentials.json`, no `WRAITH_*` variable. Provider keys still come from
  `env` (default `process.env`), and a ChatGPT sign-in from where `wraith
  login` keeps it. Given, the user's files and variables are read, and the
  project's as it says: `"trusted"`, `"untrusted"`, `"remembered"` (what
  `wraith trust` stored for the repository — `readTrust`; nothing stored is
  untrusted), or a function asked with the `ProjectInspection` when the
  project brings anything. A project still never turns on `yolo` or `auto`.
- **Precedence: an option > `overrides` > files and variables > the preset's
  defaults.** The step limit is `limits.maxSteps` when written, else
  `CODING_AGENT_MAX_STEPS` (200); agents it starts get the same.
- **No model anywhere fails at creation**, with `model/not-configured`,
  before anything is started.
- **`yolo` asks nobody, but a `deny` rule written in the config still holds**,
  and so does `permissions.mode: "deny"` unless the code says `yolo`.
  `auto` puts the classifier before `approve`, keyed by the session.
- **AGENTS.md comes with `config`.** The user's `~/.wraith/AGENTS.md`, and a
  trusted project's from its root down to `cwd`, go to the model as a message
  before the first prompt, never into `system`. A project with only an
  AGENTS.md is still one the `config` function is asked about.
- **`skipped` is where silence would be.** Project settings that were not
  loaded (an untrusted project's AGENTS.md among them), agent files that gave
  no agent, an instruction file cut at `instructions.maxBytes`, and settings of
  `wraith` the preset has nothing for (`session.*`, `logLevel`) when someone
  wrote them.
- **`session` carries one on, and an id the store does not have is an error**
  (`session/not-found`), not a new session. A resumed session runs on the
  `model` you give now.
- **Scratch files and task logs live in the temp directory, per session, and
  `close()` removes them.** Nothing is written into the project but what the
  agent writes there.
- **`grep` needs ripgrep on `PATH`** (or `tools.ripgrepPath`): unlike the
  `wraith` binary, the package carries no copy, and without one the tool's
  result says so. In a fresh container, install it first.
- **`system` is the role, not the whole prompt.** The environment block and
  `TOOL_POLICY_GUIDANCE` are always added after it.

---

## 2. A minimal working agent

One complete file. It reads configuration from disk, resolves a model, gives the
agent the built-in tools, asks before anything is written, and prints the answer.

```ts
import {
  builtinToolSource,
  createAgent,
  createPermissionPolicy,
  createSession,
  createToolRegistry,
  loadConfig,
  registryFromConfig,
  run,
  type ApprovalDecision,
  type ApprovalRequest,
} from "@wraith-ai/core";

async function approve(request: ApprovalRequest): Promise<ApprovalDecision> {
  // Your UI decides. A server may leave this promise pending for minutes.
  console.log(`allow: ${request.summary}?`);
  return "approved";
}

export async function ask(prompt: string): Promise<void> {
  const cwd = process.cwd();
  // Your own project, so its settings are welcome — see rule 49 before running on anyone else's.
  const { config } = loadConfig({ cwd, project: "trusted" });

  const providers = registryFromConfig(config, { env: (name) => process.env[name] });
  const model = await providers.resolve(config.defaultModel); // async — see rule 1

  const tools = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd,
    policy: createPermissionPolicy(config.permissions, { cwd }),
    approval: approve,
    deny: config.tools.deny,
  });

  const agent = createAgent({ model, tools, maxSteps: config.limits.maxSteps });
  const session = createSession(`session-${String(Date.now())}`);

  // One turn, kept nowhere: section 3 writes the session's `record` events to a store.
  for await (const event of run(agent, { session, prompt })) {
    if (event.type === "text-delta") process.stdout.write(event.text);
  }
  await tools.close();
}
```

Without a config file, the provider is a value you make. Each built-in one has
its own subpath, so the core's index never loads a vendor's SDK:

```ts
import { createAgent, createProviderRegistry, fromAiSdk } from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";
import { openaiCompatible } from "@wraith-ai/core/providers/openai-compatible";

const agent = createAgent({ model: openrouter({ apiKey }).model("anthropic/claude-opus-5") });

// Several, resolved by "name:model" — the reference a session records and a resume asks for.
const providers = createProviderRegistry({
  openrouter: openrouter({ apiKey }),
  local: openaiCompatible({ baseURL: "http://localhost:11434/v1" }),
  // Made on first use, so its SDK loads only if somebody asks for it.
  mistral: async () => fromAiSdk("mistral", (await import("@ai-sdk/mistral")).createMistral({ apiKey })),
});
const model = await providers.resolve("local:llama3.2");
```

`createAgent` also takes a bare AI SDK model. It runs, and it brings nothing
but its ids: no prices, no window, no prompt-cache fields, and no reference for
a resumed session to ask for again. `fromAiSdk(name, sdk, { capabilities })`
turns any AI SDK provider into one that brings all four.

A tool of your own is an async function with a schema. It never talks to the
model, never prints, and never asks for permission — the policy does that:

```ts
import { defineTool, type ToolSource } from "@wraith-ai/core";
import { z } from "zod";

const countWords = defineTool({
  name: "count_words",
  description: "Count the words in a piece of text.",
  danger: "safe",
  inputSchema: z.object({ text: z.string() }),
  describe: (input) => `${input.text.length} characters`,
  execute: async (input) => ({ words: input.text.split(/\s+/).length }),
  describeResult: (output) => `${output.words} words`,
});

const myTools: ToolSource = { id: "example", list: async () => [countWords] };
// then: createToolRegistry({ sources: [builtinToolSource(), myTools], ... })
```

`describe` and `describeResult` are optional, and the only place that knows
which argument is worth showing. Without them a screen has nothing but
`{"text":"…"}` to print, so a call reads as its JSON — write them and
`describeTools(registry.entries)` turns any `tool-call` event into words.
`describeResult` must come after `execute`: its parameter type is inferred from
that return value, and TypeScript resolves the two in the order they are
written.

A complete, compiled version of both lives in `examples/custom-tool.ts`.

A tool that writes files can also let a person see **what** it changes, without
the model ever receiving it. `preview(input, context)` returns
`{ path, before, after }` computed without writing, and the approval prompt draws
it as a diff; inside `execute`, `context.showChange({ path, before, after })`
reports what was actually written, and the diff lands under the call in the
transcript and in the session log. Neither goes into `output`, which is the
model's answer — a diff there would put the file into the context on every edit.
An image the model should see goes the other way, through
`context.attach(image)` (rule 85).

---

## 3. Sessions that outlive the process

A session is a conversation plus what it cost. On disk it is an **append-only
log** of records, and the `Session` object you hold is a projection of that log —
so writing never rewrites megabytes, and a crash costs one line rather than a
history.

`run()` never touches storage. Every record it adds to the session leaves as a
`record` event, in order, before the run goes on. You append each one and move
your own copy forward with the same rule the store replays on load — after the
write, never before it, so your copy is never ahead of the log.

```ts
import {
  applyRecords,
  createFileSessionStore,
  loadConfig,
  run,
  type Session,
  type SessionStore,
} from "@wraith-ai/core";

const { config, paths } = loadConfig({ project: "trusted" });
const store = createFileSessionStore({
  dir: config.session.dir ?? paths.projectSessionsDir, // one directory per repository
});

// Resume by id, or start fresh. `get` returns null for an unknown id.
async function open(id?: string): Promise<Session> {
  const found = id === undefined ? null : await store.get(id);
  return found ?? store.create({ meta: { cwd: process.cwd() } });
}

const session = await open(process.argv[3]);
let updated = session;

for await (const event of run(agent, { session, prompt: "carry on" })) {
  if (event.type !== "record") continue;
  await store.append(session.id, [event.record]);
  updated = applyRecords(updated, [event.record]);
}
```

`createMemorySessionStore()` is the same store with nothing behind it, for tests
and for a process that keeps no history. Both pass the same contract suite, so
swapping one for the other changes nothing above.

**To keep sessions somewhere else** — Postgres, SQLite, an object store — write
a `SessionBackend` and hand it to `createSessionStore`. A backend keeps records
in the order given and returns them unchanged; it never reads what a record
says. The store numbers records (`seq`), dates the undated ones, keeps the
running totals, closes every append with a checkpoint and builds the `Session`.

```ts
import { createSessionStore, type SessionBackend } from "@wraith-ai/core";

const backend: SessionBackend = {
  create: async (id, records) => {}, // `session/exists` when the id is taken
  append: async (id, records) => {}, // all of them after what is kept, or none
  read: async (id) => null, // every record in order, or null
  ends: async (id) => null, // { first, last }, or null
  list: async (limit) => [], // { first, last } of every session
  delete: async (id) => false, // true when something was removed
};

const store = createSessionStore(backend);
```

Records arrive already numbered, so a database can refuse a second writer with
a unique index on `(session id, seq)` and report it as
`session/concurrent-write`. `sessionBackendContract` from `@wraith-ai/testing`
is the list of checks the file and memory backends pass; run it over yours:
`for (const check of sessionBackendContract(make)) test(check.name, check.run)`.

**Which project this is** comes from git, read from its files — no process is
spawned. `loadConfig` answers three different questions and `paths` carries one
field for each:

| Field | What it is | Use it for |
| --- | --- | --- |
| `projectRoot` | where `.wraith/` is: the nearest one at or above `cwd`, never above the checkout | the team's settings and prompt |
| `checkoutRoot`, `gitDir` | the git checkout around `cwd` — a working tree, or one linked worktree | the branch (`<gitDir>/HEAD`), "the same place as last time" |
| `repoRoot` | the repository's main checkout, also from a worktree | whatever is kept per repository: `projectSessionsDir` is named after it, and so should your trust answers be |

So every subdirectory and every worktree of a repository shares one session
directory, and a directory with no git falls back to `.wraith/` and then `cwd`.
A worktree is only believed about its repository when git's own files in that
repository point back at it — a folder cannot claim somebody else's. Because the
directory is shared, "continue the last session" has to mean the last one
*started here*, or a worktree resumes another worktree's conversation. Two
functions carry that rule, so do not write it yourself:

```ts
import { checkoutMeta, inCheckout } from "@wraith-ai/core";

const fresh = await store.create({ meta: { source: "mine", ...checkoutMeta(paths) } });
const last = (await store.list()).find((summary) => inCheckout(summary, paths));
```

`inCheckout` also knows the two things a hand-written comparison gets wrong: a
session from before this was recorded belongs to the main checkout, and on
Windows the same path in another case is the same place.

Calling `resolveAppPaths` yourself instead of `loadConfig`? Then pass `entryKind`
and `readFile` next to `hasProjectDir`; without them git is never looked at and
the root is `.wraith/` or `cwd`, as it is for a host with no disk.

**Compaction** is what keeps a long session inside the context window: a model
writes a structured summary of the older turns and the recent turns stay
verbatim. It is off unless you pass a compactor, and `createCompactor` requires
a `contextLimit` — a compactor that cannot know when to fire would be built,
wired, and silently idle, so the decision to run without one is yours to write:

```ts
import { catalogTables, createAgent, createCompactor, createModelsDevCapabilities } from "@wraith-ai/core";

const capabilities = createModelsDevCapabilities({ storage, tables: catalogTables(config.providers) });
await capabilities.load();               // reads storage; never calls out
const providers = registryFromConfig(config, { env, capabilities });
const model = await providers.resolve(config.defaultModel);
const contextLimit = model.contextLimit; // read through the provider's view of the catalog

const agent = createAgent({
  model,
  tools,
  ...(contextLimit === undefined
    ? {}                                  // unknown window: no compaction, run anyway
    : { compactor: createCompactor({ model, contextLimit }) }),
});
```

When it fires, the run emits a `compaction` event and the log gains a
`compaction` record. A resumed session replays that record and sees exactly the
history the live run saw.

Writing the summary takes a model call, often tens of seconds, so the run first
emits `compaction-start`. Every `compaction-start` is followed by exactly one of
`compaction` or `compaction-failed`, and that is the whole rule for a "compacting…"
indicator: show it on the first, take it down on either of the other two. A failed
summary does not end the run — it goes on uncompacted — unless the run was
cancelled, in which case `compaction-failed` carries `run/aborted` and the run ends
as `aborted` with its records intact. A custom `Compactor` announces its start by
calling `input.onStart()` just before its model call; one that never does still
works, without the start event.

`maybeCompact` decides by the threshold. To compact because somebody asked — a
`/compact` command — call the optional `compactNow(input, note?)`: it skips the
threshold, keeps the same tail, and returns `null` without calling the model when
nothing is older than that tail. The note says what the summary should hold on
to; blank means none. The method is optional on the interface, so check for it
and say so when it is missing rather than calling it blind:

```ts
const compactor = agent.compactor;
if (compactor?.compactNow === undefined) {
  // This compactor only compacts on its own, at the threshold.
} else {
  const result = await compactor.compactNow({ messages: session.messages }, "keep the file list");
  if (result !== null) {
    const messages = applyCompaction(session.messages, result);
    // …then append a `compaction` record and a `usage` record, as the loop does.
  }
}
```

A custom `Compactor` may leave `compactNow` out; `createCompactor` provides it.

A complete, compiled version lives in `examples/session-resume.ts`.

### Naming a session

A session picker showing ids and dates is a picker nobody uses, so a session
carries a title. It is a **record**, not a field: `/rename`, an auto-title and a
name derived from the first message are then one mechanism rather than three,
and `SessionStore` stays at six methods.

```ts
await store.append(session.id, [
  { type: "usage", usage: suggestion.usage },              // money first, on its own
  { type: "title", title: suggestion.title, source: "model" },
]);
```

A session a conversation holds is named through it instead —
`await chat.append([...])` with the same records — so the title queues behind
the conversation's own writes (rule 68). A title is accepted in the middle of a
run.

`source` is the whole design. It ranks `message < model < user`, and the ranking
is enforced when the log is replayed, not by whoever appends — so a second front
end cannot get it wrong by forgetting to check. A name a person chose is final;
a model may improve on the line taken from the first prompt; nothing may
downgrade. `SessionSummary.title` is what comes back out, and it is absent for a
session that has no user turn yet — inventing one is worse than showing none.

`createTitler({ model })` writes it, `session.autoTitle` turns it off, and
`session.titleModel` points it at a cheaper model. Ask once, after the first
turn, and never block on it: the derived name is already there, so a titler that
fails costs nothing.

### What a run costs, and how full the context is

Both are read off the event stream, so a front end that never sees a catalog can
still draw them. Three facts carry everything:

| Where | What |
| --- | --- |
| `run-start.contextLimit` | the window, when the host knows one |
| `step-finish.stepUsage` | what *this* request weighed and cost |
| `run-finish.usage` | the running total, with `costSource` |

```ts
// Prices and the window come off the model; pass your own to override.
const agent = createAgent({ model, tools });

// The percentage is against the compaction threshold, never the raw window —
// one function, shared with the compactor, so the two cannot disagree.
const context = contextUsage(defaultCompactionPolicy, contextLimit, lastInputTokens);
`${Math.round(context.fraction * 100)}% of the way to compaction`;
```

`usage.costMicros` is an integer number of micro-dollars, and `usage.costSource`
says whether it is the provider's own figure (`"provider"`) or our arithmetic
(`"estimate"`). A total that mixes the two reports `"estimate"`: the weakest
source wins, because that is the only direction in which being wrong does not
flatter us.

The two differ by less than you might expect and for a reason worth knowing:
OpenRouter prices a model **per upstream provider**, while a catalog publishes
one price per model id. Pin an upstream — or let routing pick one — and the
estimate is off by whatever that provider charges over the list price. Measured
here: 1.19× on DeepInfra. `sessions show` names the upstream that served the
turn, which is also the answer to "why did my cache read come back zero".

A model nobody has priced produces **no** `costMicros` at all. Print `—` for
that, not `$0.00` — zero is true for a local Ollama and false for a company
gateway, and the only thing separating them is whether somebody wrote a price
down. You can write one, next to where the model is already named:

```json
{ "models": { "gateway": { "model": "corp:llama-70b",
                           "pricing": { "input": 0.9, "output": 0.9 } } } }
```

`examples/cost-and-context.ts` is a complete status bar built from those three
facts and nothing else.

---

## 4. Rules and traps

Numbered because they are rules, not advice. Each one is something the types
will not tell you.

1. **`providers.resolve()` is asynchronous.** A registry loads a provider's SDK
   the first time that provider is asked for, so resolving returns a promise.
   `await` it. `provider.model(id)` on a provider you hold is synchronous.
2. **What a run adds to the session is in its events, not in its return value.**
   Every record leaves as a `record` event, so `for await` loses nothing you
   must store. The return value says how the run ended — `reason` and the run's
   `usage` — and `for await` drops it; drive the generator by hand with
   `while (!next.done) { … next = await stream.next(); }` when you need it, as
   `createConversation` does to hand it over in `turn-end`. The reason is also
   in the `finish` record, which every run that does not throw sends.
   **Leaving the stream early ends the run.** `break`, `return` or a throw out of
   `for await` closes the generator, and the run aborts the model's request and
   tells the tools still running to stop; your own `signal` is left as it was.
   A `while` loop left early closes nothing, so close it yourself:
   `try { … } finally { await stream.return() }`.
3. **Tools go to the model without `execute`.** Never pass a tool with an
   `execute` function to `streamText` yourself; the registry hands the model
   `{ description, inputSchema }` and runs the tool on our side. That is what
   makes approval possible at all.
4. **Permissions live in the tool runner, never in the loop.** Do not check
   permissions inside a tool's `execute` and do not throw from one to block a
   call. Declare `danger` and `resources`, and let the policy decide.
5. **A refusal is a tool result, not an exception.** Denied calls come back as
   `tool-error` events and reach the model as tool output, so it can take another
   route. Do not turn a refusal into a thrown error; it would end the run.
6. **Never hard-code a model id.** Catalogues change weekly. Models come from
   configuration profiles, resolved by name.
7. **Every path a tool touches goes through `resolveInWorkspace(context, path)`.**
   It is what keeps the agent inside its workspace, and the policy denies
   anything outside it regardless of the rules. Pass the tool's context, not
   `context.cwd`: the context also carries the roots a host opened (rule 57), and
   a tool that passes the bare directory refuses them. A tool that writes passes
   `"write"` as the third argument. Report paths with `displayPath(cwd, path)`.
8. **Branch on `AgentError.code`, never on the message.** Codes are stable and
   tested; messages are free to change. A message says what is wrong and names
   no command, because the commands are yours: add "run this to fix it" by code,
   from `details` (`providers` on `model/not-configured`, `provider` on
   `config/not-signed-in`, `keyFor` on the `config/invalid` for a key written
   as a setting). `formatEvent` takes that function as `hint`; ours is
   `apps/cli/src/hints.ts`.
9. **The core never writes to a terminal.** No `console.*`, no colours, no
   `process.exit` in `@wraith-ai/core`. Rendering is the host's job.
10. **Every event is plain JSON, and a renderer must ignore types it does not
    know.** Always write a `default:` case. New event types are additive and
    will appear.
11. **A tool returns data, not formatted text.** Return an object; format it in
    the UI layer. The model reads the JSON perfectly well.
12. **An "ask" verdict with no `approval` handler is a refusal.** A head-less host
    that wants tools to run must either supply a handler or configure a policy
    that allows them (`mode: "yolo"`, or explicit rules). The mode is called
    `yolo` and not `auto` on purpose: it skips every check. "Auto mode" in other
    agents means a model vets the call, which is an `ApprovalHandler`, not a mode.
13. **The strictest matching rule wins, not the first.** Every rule is consulted
    and `deny` beats `ask` beats `allow`, so a deny rule cannot be given a
    narrower allow as an exception. Write the exception as a tighter deny.
14. **A shell command rule is matched per sub-command.** `git *` does not permit
    `git status && rm -rf src`; each segment is judged on its own. Anything the
    text cannot settle — `$(…)`, backticks, `$VAR`, `>` redirection, wrappers
    like `sudo`, `xargs`, `sh -c`, `find -delete` — downgrades a rule-based
    allow to an ask. Do not treat the allowlist as a sandbox; it is a filter.
15. **`bash` is bash on every platform, Windows included.** It runs `bash -c`,
    not the platform's default shell, and a missing bash is `tool/missing-binary`
    rather than a quiet fall back to `cmd.exe`. This is not tidiness: permission
    rules are matched against POSIX grammar, so running a different shell would
    judge one language and execute another. On Windows it is found by asking
    `git --exec-path` before `PATH` — Git for Windows ships bash but leaves it
    off `PATH`, and wherever WSL is enabled `bash` on `PATH` is WSL's launcher,
    which runs the command in Linux — and `tools.bashPath` overrides everything.
16. **Tell the model where it is.** The core builds no system prompt for you,
    and an agent with no environment spends its first steps discovering the
    platform, the shell and the directory layout by running commands.
    `environmentBlock({ cwd, paths })` returns those facts as a fragment for
    `composeSystemPrompt`: the working directory, the project root, the
    platform, the shell, today's date, the git branch and a top-level listing.
    Pass `model` to state it, and `session` for lines that name the session,
    such as a scratch directory; they go last so the rest stays one cached
    prefix. It reads the disk, so call it once when you assemble the agent.
    AGENTS.md is not part of it: `loadInstructions(loaded, { cwd })` reads the
    user's file and, only for a project you trusted, the project's from its
    root down to `cwd`, and `createAgent({ instructions: found?.text })` hands
    them on. The loop sends them as a host message before the prompt, never in
    the system prompt, sends them again after a compaction drops them, and
    sends a changed text with a line saying it replaces the old one. Pass the
    same text to `createSubagents({ instructions })`. Pass the `LoadedConfig`
    itself, not paths you resolved again: its trust decision is what keeps an
    untrusted project's file out. `instructionFilesOf(message)` names the files
    for a front end that draws the message as one line.
17. **`ToolRunContext.emit` publishes while the call is still running.** Use it
    for anything an observer needs before the outcome — an approval request
    above all, because a remote handler learns there is a question to answer
    only from the event stream. Returning events in `ToolOutcome.events` still
    works and still arrives after the fact.
18. **A source that sets `namespace` has its tools renamed** to
    `<namespace>__<tool>`; without it the plain names are used and a clash with
    another source is an error rather than a silent rename. Write permission
    rules against the name the model sees.
19. **`grep` needs a real ripgrep, and there is no JavaScript fallback** — on
    purpose: a search with different semantics would be worse than a clear
    error. Where it comes from is the core's decision, in this order:
    `tools.ripgrepPath`, then a copy unpacked from the binary into
    `~/.wraith/cache/bin/`, then `rg` on `PATH`. A bundled copy that will not
    run falls back to `PATH`; a *configured* path that will not run is an error,
    because silently routing around what somebody wrote down is how an ignored
    setting becomes an unexplainable bug report. If you embed your own copy,
    hand it over as `builtinToolSource({ ripgrep: { bundled, cacheDir } })` —
    and do not copy it out with `fs.copyFile`, which cannot read a compiled
    binary's virtual filesystem. `readFile` can.
20. **Persist every `record` event, as it comes.** The records are what
    happened: messages, usage, compaction, and the `approval` records saying who
    let each guarded call through and what deciding cost. Appending them keeps
    the full history and lets a reload reproduce what the model saw; after
    compaction most of the old messages are gone from that view, and still in
    the log. Drop them and an unattended run leaves no trace of the decisions it
    made. Write each one before you pull the next event: the run waits, so a
    process that dies mid-turn loses one event's worth, not the turn and the
    tool calls that already changed files. A history that ends on a call
    without its result — the process died between the two — is answered by the
    next run, which tells the model the call may or may not have happened.
    Each record carries `ts`, the moment the run made it. The store keeps a
    `ts` it is given and dates only records that arrive without one; otherwise
    a session written in batches shows every prompt at the minute its batch was
    written. A backend of your own dates nothing.
    With `createFileSessionStore`, a session's file opens with its first
    message: one nobody wrote in leaves nothing on disk, is missing from
    `list()`, and exists only in the store instance that created it. That is
    `createSessionStore`'s `deferUntilFirstMessage` option, which the file
    store turns on. A server that returns an id before the first message leaves
    it off: the session is kept from `create()`, so it remains available
    across restarts or different server instances.
21. **`SessionStore` has no `save`.** Writing is `append(id, records)`. There is
    no method that stores a whole session, on purpose: two write paths that must
    agree eventually stop agreeing.
22. **A compactor never returns messages, only a decision.** `CompactionResult`
    says how many trailing messages survive and what the summary is; the loop
    rebuilds the history with `applyCompaction`, the same rule a reload uses. A
    custom compactor that returned its own array could make a resumed session
    behave differently from the live one.
23. **Never cut history between a tool call and its result.** A dangling
    `tool-result` is a 400 from the provider, not a worse answer. Cut at user
    turns — `findCut()` does, and so must anything you write in its place.
24. **An unknown context window means no compaction, not a guessed one.**
    `createCompactor` requires `contextLimit`, so this is a branch you write
    rather than a null you receive. Capability data may improve behaviour; it
    must never gate a run — a model released yesterday has to work.
25. **Capabilities load from storage; refreshing is a separate call.** `load()`
    never touches the network so a cold start cannot hang on it. Call
    `refresh()` from a command, on a schedule, or when `isStale()` — and treat
    `"unavailable"` as normal. Storage is optional: without it the catalog
    lives in memory and `load()` has nothing to read. If you want a floor, pass
    `snapshot` — `createModelsDevCapabilities({ storage, snapshot })` — it is in
    use from the start, and whatever `load()` finds in storage replaces it. A
    snapshot need not be ours: `parseCapabilityIndex` turns a models.dev payload
    you fetched yourself into one. Ours ships in a separate export
    subpath, `@wraith-ai/core/snapshot`, so a host that would rather not carry
    a few hundred kilobytes of catalog simply does not import it. A snapshot can
    only ever *add* knowledge: an id it does not know still answers "I don't
    know", which is the same thing an empty catalog says.
26. **The session id is the cache's routing key, and the run sets it.** Every
    request of `run(agent, { session })` carries `model.requestFields(session.id)`,
    so one conversation lands on the machine holding its cached prefix. A model
    knows no session, so one agent can serve many, and the session may be
    opened after the model is resolved. A bare AI SDK model has no fields to
    send: wrap its provider with `fromAiSdk` to get them.
27. **Never put a clock in the system prompt.** A date, a step counter or
    anything else that changes between steps invalidates the cached prefix on
    every single request. Put changing facts in the last user message. The same
    goes for switching `reasoning` effort mid-session: on most models it
    rewrites the prefix (on the few that can say it per turn, rule 53).
    Between processes the loop protects you: a session stores the system prompt
    it was sent (`Session.system`) and a resumed run sends that one, not the one
    you just built — a fresh prompt enters only on a model switch or a
    compaction, where the cache is lost anyway.
28. **History only ever grows at the end.** Do not insert reminders before
    existing messages, reorder them, or rewrite them. Everything before the
    newest message is the prefix a provider caches; touching it throws that
    cache away without any error to tell you.
29. **Prompt caching fails silently, so read the counters.** `usage`
    carries `cacheReadTokens` and `cacheWriteTokens`. A prompt shorter than the
    model's minimum (512 tokens on Opus 5, 1024 on Sonnet 5, 4096 on Haiku 4.5)
    is simply not cached and nobody reports it — a zero read count is the only
    signal you get.
30. **Do not send OpenAI cache fields to a local runtime.** For an
    `openai-compatible` provider they are opt-in via
    `cache: { dialect: "openai" }`, because vLLM answers an unrecognised body
    field with a 400. Local engines cache prefixes on their own anyway.
31. **In an approval handler, `undefined` means "I am not answering".** A
    decision — approved or denied — settles the question and no other handler is
    consulted. Only silence travels onward. Return silence when your handler
    *could not decide*: a timeout, a dead backend, an answer it could not parse.
    Returning `"denied"` for those blocks the agent for as long as the backend is
    down, and records it as though a person refused. Compose handlers with
    `chainApproval(...)` rather than writing the loop: it is that one rule, and
    it is the one worth not re-deriving.
32. **An automatic handler must say who it is.** Return
    `{ decision, decidedBy: "classifier", reason }`, not a bare `"denied"`. The
    bare form compiles, passes tests, and writes a refusal into the log with no
    reason and with a human's name on it.
33. **The classifier judges the conversation, not the command.** It is handed
    the user's messages and the agent's tool calls — never the agent's prose and
    never tool results, so hostile text from a file read cannot address the
    judge, and the agent cannot argue itself into permission. Two consequences
    to plan for: it cannot tell a URL taken from a server response from one the
    model invented, and it reads history *after* compaction, so a boundary the
    user set an hour ago survives only if your summary keeps it.
34. **"Stop asking about my own files" is a policy setting, not a classifier
    setting.** Use `permissions.workspaceWrites: "allow"`; writing outside the
    workspace stays denied and no rule can lift that. `classifier.decides` does
    something different — it says which danger levels the classifier may
    *settle* (`write`, `exec` and `network` by default), and anything you take
    off that list goes to a human instead of going through. Setting
    `decides: ["exec"]` alone turns every edit into a prompt rather than into a
    free pass.
35. **Give a side mechanism its own model reference and its own cache key.**
    `resolveAuxiliaryModel(providers, { ref, inheritFrom })` covers the
    classifier, the compactor and the titler: `"inherit"` means the run's own
    model, anything else is an ordinary profile — a local Ollama judging a run
    on OpenRouter is two references, not a special mode. Hand each the `Model`
    and a key of its own: ``createClassifierApproval({ model, cacheKey:
    `classifier:${session.id}` })`` keeps the judge's prefix from evicting the
    run's, and the titler takes `cacheKey` the same way. The compactor takes no
    key: the run passes it the session's. Prices come with the model.
36. **Leave `env` out of `registryFromConfig` unless the process's
    environment is yours to spend.** That option is the *only* way an API key can
    reach the registry from the environment, and the environment wins over a
    key in the config object. A multi-tenant server that passes
    `env: (name) => process.env[name]` has arranged for one
    stray `OPENROUTER_API_KEY` on the host — in a Dockerfile, in CI, exported by
    somebody a year ago — to serve every tenant that has no key of its own, on
    the operator's account, with nothing anywhere reporting it. Pass no `env`
    and put the tenant's key in `providers.<name>.apiKey`; then the only key in
    play is the one you meant.
37. **The key resolution order belongs to the registry, not to your code.** It is
    environment, then whatever the config carries. If you need to *show* where a
    key came from — a status line, a doctor command — ask
    `registry.keyOrigin(name)` instead of walking the same sources again. Two
    places deciding what beats what is how a status display starts contradicting
    the run it is meant to explain.
38. **`.wraith` is this product's name, not yours.** If you are building your own
    CLI or TUI on the core, pass an identity and every derived path follows it:

    ```ts
    const FORGE = defineApp({ name: "forge" });      // .forge/, FORGE_HOME, FORGE_MODEL
    const { config, paths } = loadConfig({ app: FORGE, project: "trusted" });
    ```

    It is optional everywhere and defaults to Wraith, so omitting it changes
    nothing. Importing this core as a *library* needs none of it: you never call
    `loadConfig`, so no directory of ours is ever created. The file names inside
    the directory (`config.json`, `prompt.md`, `credentials.json`) stay fixed —
    the directory already namespaces them. A complete, compiled version, with
    the one guard worth verifying before you ship, lives in
    `examples/custom-app-name.ts`.
39. **Never bill `inputTokens`.** It includes the tokens read from the prompt
    cache — that is the SDK's contract — so multiplying it by the input rate
    charges those at ten times their price. On a measured turn of ours that was
    a sevenfold overcharge, on exactly the turn caching was meant to make cheap.
    The bill uses `noCacheTokens`, or the input minus the cache counters when a
    provider does not report it. The *context meter* is the opposite: it takes
    `inputTokens` alone, because adding the cache read would count the same
    prompt twice. Two sums, one field, opposite rules — and both implementations
    look identical and return a number.
40. **Cost is frozen when a record is written, and reading only ever sums.** The
    log says which model wrote which turn, so pricing history at display time
    looks possible and would change the past: switch to a cheaper model and
    yesterday's spend drops. `costMicros` is computed once, at the call.
41. **Measure the context against the compaction threshold, not the window.**
    `contextUsage(policy, limit, lastInputTokens)` is the one implementation,
    shared with the compactor. A bar drawn against the raw window reads 60% at
    the moment compaction takes half the history away — it says there is room
    exactly when there is none. No `contextLimit` means **no bar**: not 0%, not
    100%, nothing.
42. **A field on an event is not a field in the log.** They are separate type
    families with separate readers, and a value that reaches a live terminal can
    still be absent from `sessions show` an hour later. If it matters after the
    process exits, follow it all the way to a record and write the regression
    that walks both halves.
43. **Between turns, the history comes from the records you wrote.** Not from
    re-reading the store, and not from appending the answer to your own copy:
    `session = applyRecords(session, [record])` for each `record` event, once it
    is written. Compaction can rewrite the history in the middle of a run, and
    applying its record does exactly what the store does on load, so there is
    one road to the history the model now sees — a second one is the illness
    `applyCompaction` already cured once here. Apply a record only after the
    write succeeds: applied first, a failed write leaves your copy one record
    ahead of the log, and that record can be the call a written result answers,
    a history every provider rejects. A session advanced by its messages alone
    keeps a stale `meta` and no `system`, so every turn looks like a model
    change to the loop — it logs the whole system prompt again each time and
    never keeps to the prompt the session was cached with (rule 27).
44. **Changing the model mid-session means assembling again.** There is no
    setter, so switching is a second
    `resolve` + `createToolRegistry` + `createAgent`, and the old registry has
    to be closed or every switch leaks one. Build the new one *before* closing
    the old, or a model name the registry rejects leaves you with no agent and a
    live conversation. Changing the permission mode must *not* go this way: a
    rebuild closes the registry the running turn is using. Compose the policy
    and the handler once and have them read the mode per call (section 6,
    rule 5; `examples/approval-modes.ts`).
45. **Streamed prose is finished in blocks, never in tokens.** `text-delta` has
    no line boundaries and markdown has no meaning until a block closes, so
    rendering deltas directly shows raw `**` and half-open fences.
    `createProseStream()` holds the partial block and hands back only the lines
    that will never change again; a frame you can redraw shows `pending()` as a
    live tail, a stream you cannot take back simply waits. Both call the same
    function, which is the only reason the two look alike. `pending()` covers
    whole lines only and returns the same array until another line finishes, so
    redraw when the array changes, not on every delta; `holding()` says there is
    text it is not showing yet, which is when to show that something is coming.
    Tables are the one block that depends on the width: pass `width` and they
    come back fitted to it; a frame that wraps at paint time has no width to
    give, so it asks for `deferTables: true` and fits each `TableBlock` when it
    draws — which is what lets a resize re-fit the table instead of breaking it.
46. **A long transcript is append-only or it is slow.** Keep finished lines in a
    list you never recompute. Re-rendering settled markdown on every delta is
    the flicker the block split exists to remove, and in Ink it is also the
    reason `<Static>` exists — which in turn means shrinking that list does not
    un-print anything.
47. **A custom `ToolRunner` runs its calls one at a time until it answers
    `preflight`.** The loop runs consecutive calls the runner marks `"parallel"`
    side by side and everything else alone, so a write or a command also holds
    back what comes after it. No method means the old one-by-one loop. The
    answer is a scheduling hint: `preflight` must not ask anyone, run anything or
    emit, and `execute` must still apply the policy itself — a runner that skips
    the check because preflight already said yes has made its scheduler its
    permission system. Mark only calls that just read: two edits of one file in
    one message are two read-modify-writes the model meant in order.
48. **Tool results can arrive out of order; the history never is.** Inside a
    group a fast read's `tool-result` overtakes a slow one's. The tool message
    and the `record` events keep the order the model asked in. If you draw tools
    yourself instead of through `createToolStream`, pair by `toolCallId`, and
    show a call as waiting only until its `tool-start` — calls running side by
    side are not queued, they are only printed later.
49. **`loadConfig` needs `project: "trusted" | "untrusted"`, and there is no
    default.** A repository can carry `.wraith/config.json` and a `.env` that Bun
    loads on its own; both can point the agent at a program to run and at a
    server that receives your API key. `"untrusted"` skips the project's files
    and every `WRAITH_*` variable its `.env` files declare. The core never asks
    anyone: the answer is your host's. Your own project — `"trusted"`. A server
    working on repositories it was sent — `"untrusted"`. An interactive host —
    `inspectProject({ cwd })` says whether there is anything to ask about, and
    `examples/project-trust.ts` asks and remembers. Two things hold whatever you
    answer: a project never turns on `yolo` or the classifier's auto mode, and a
    `.env` never moves `WRAITH_HOME`. What was refused is in `loaded.ignored`;
    show it, or the protection reads as a setting that does not work.
50. **A provider of type `"openai-codex"` runs on one person's ChatGPT
    subscription, not on a key — and only works if you give the registry
    somewhere to keep the sign-in.** Pass `credentials` to
    `registryFromConfig`, or to `openaiCodex({ credentials })` from
    `@wraith-ai/core/providers/openai-codex`: `memoryCredentialStore({ codex:
    { access, refresh, expires } })` for one user in one process,
    `fileCredentialStore(dir)`, which locks its files, or your own
    `CredentialStore`. The sign-in is kept under the provider's name:
    `openaiCodex()` is named `"codex"`, as `wraith login codex` is, so
    `fileCredentialStore(paths.userOAuthDir)` gives it the CLI's sign-in.
    `provider.signIn()` starts one without a registry and `signedIn()` says
    whether one is kept; through a registry, `needsSignIn(name)` answers the
    same before anything is loaded, and is `false` for a provider with a key.
    Its `modify` must run one call at a time per provider, **across processes
    too** if two of them share the sign-in: a refresh token works once, and two
    refreshes of the same one can cost the sign-in. `keyOrigin()` answers
    `{ source: "sign-in" }` for these providers and `registry.signIn(name)`
    starts a login — the same `SignIn` an MCP server gives (rule 76): you open
    `url`, a pasted answer goes to `complete`, and `done` settles once the
    credential is stored. Without a store the model fails to build with
    `config/not-signed-in`. **One subscription serves one person.** OpenAI
    tolerates third-party tools on a personal account and flags a subscription
    turned into API traffic for others — so never back a multi-tenant server
    with one.
51. **A `ModelCapabilities` of your own must implement `list(table)`.** It is
    keyed by models.dev table, not by provider, and it is what a model picker
    reads; answer `[]` when you have no list, which means "no list", never "no
    models". Never list a row your `lookup` cannot find. Which table a provider
    reads is `catalogView(name, type)`, and `listInView` / `lookupInView` apply
    it: a provider of type `"openai-codex"` reads the `openai` table, narrowed to
    what the ChatGPT backend serves (`CODEX_MODELS`) and with that backend's
    window. With `createModelsDevCapabilities`, pass
    `tables: catalogTables(config.providers)`.
52. **Effort for one session is `resolve(ref, { reasoning })`.** It
    wins over the profile's; `"provider-default"` clears the profile's.
    Auxiliary models (`resolveAuxiliaryModel`) never take it. On OpenRouter the
    factory itself turns the portable level into what the vendor reads — the
    vendor's SDK ignores `reasoning` — so do not also set
    `providerOptions.openrouter.reasoning` unless you mean to replace it whole.
    On Codex the factory sends it as `providerOptions.openai.reasoningEffort`,
    which a value of your own there replaces.
53. **Answers carry the effort they were produced at, under
    `providerOptions.turn` (`TURN_OPTIONS_KEY`).** The loop stamps them; do not
    strip the key when you store or edit history. On the models that take an
    effort change mid-conversation (`TURN_EFFORT_MODELS`, on OpenRouter and on
    Codex), the factory
    reads those stamps to change effort without restarting the prompt cache, and
    history without them costs a cache restart per change.
54. **A resumed session carries on with what it ran on:
    `resumeModel(config, session)`.** It gives a ref `resolve()` takes and the
    effort, as a pair. A session that ran without an effort comes back as
    `provider-default`, so a default of your own is not laid over it. Skip it
    when you name a model yourself — that model brings
    its own profile's effort. Do not rebuild the ref from `session.meta`: a
    profile renamed since would resolve as a bare model id on the only provider
    and quietly pick the wrong model.
55. **Hand the classifier a `Model`, not a bare SDK model.** The first stage
    should think as little as the model allows, and only the model's catalog
    entry says how little that is — `none` where the model has it, otherwise
    its lowest level. With no entry, it asks for `low`, which nearly every reasoning
    model takes; a fixed `none` is refused by models without that level
    (GPT-6.1 Sol, GPT-6 Astra), and a refused first stage is "unsure", so every
    question goes to a person and the classifier looks switched off.
56. **Call `stopRunningProcesses()` on every way out of your process.** A `bash`
    call is a child process, and the core hooks no exit handler: it does not
    manage the process it runs in. Aborting the run's signal kills the command
    and everything under it, but a host that leaves without aborting — a quit
    command mid-turn, a second Ctrl+C — leaves it running, and on Windows a
    child outlives its parent. One call before `process.exit`.
57. **A directory outside `cwd` is opened by the host, to the policy and to the
    registry alike.** Pass the same `roots` — `{ path, access: "read" | "write" }`,
    absolute — to `createPermissionPolicy(config, { cwd, roots })` and to
    `createToolRegistry({ cwd, roots, … })`. Leave one of them out and the call
    is refused, by the policy or by the tool, which is the safe way for the two
    to disagree. Only an absolute path reaches a root; a rule with `path` never
    matches one; a write to a `"read"` root is denied even in `yolo`; a write to
    a `"write"` root needs no approval. Open nothing and nothing changes.
58. **Give the registry a `resultsDir` and output too big to return is saved
    instead of lost.** `bash` returns at most 64 KB per stream — the end of it,
    because that is where a failing command says why. With a
    `resultsDir` the whole output goes to a file there and the result carries
    `outputPath` and a `notice` naming it, so the model can `read_file` or `grep`
    the rest. The directory has to be inside `cwd` or a root, or the registry
    throws `config/invalid` — files would be saved that nothing could read back.
    If your sessions outlive the process, so must this directory: the stored
    tool result keeps the path. With the file store, put it under
    `sessionSideDir(dir, sessionId)`, which `delete` removes with the log.
    In a tool of your own, `openSpill(context, "my_tool")` hands you the file to
    write to, or `undefined` when the host gave no directory.

    ```ts
    const resultsDir = join(sessionSideDir(sessionsDir, session.id), "tool-results");
    const roots = [{ path: resultsDir, access: "read" as const }];

    const policy = createPermissionPolicy(config.permissions, { cwd, roots });
    const tools = await createToolRegistry({
      sources: [builtinToolSource()],
      cwd,
      roots,
      resultsDir,
      policy,
    });
    ```
59. **On Windows the shell prints paths its own way, and the model sends them
    back.** `pwd` under Git Bash says `/c/Users/me/x`; the file tools and the
    policy read that as `C:/Users/me/x`, and there is nothing for you to do. The
    one spelling nobody can derive is the temp directory, which Git Bash mounts
    at `/tmp`. A root there needs `alias` — the name the shell gives it — or the
    path `pwd` just printed is refused as outside the workspace. And make the
    directory before a tool runs: `bash` with `cwd` in a directory that is not
    there fails, and the core creates none.

    ```ts
    const scratch = join(tmpdir(), "my-app", session.id);
    mkdirSync(scratch, { recursive: true });

    const roots = [{
      path: scratch,
      access: "write" as const,
      ...(process.platform === "win32" ? { alias: `/tmp/my-app/${session.id}` } : {}),
    }];
    ```
60. **The network tools are a source of their own, and nothing leaves the
    machine until you add it.** `builtinToolSource()` has neither.
    `webToolSource()` gives `web_fetch` and `web_search`, both
    `danger: "network"`, so `mode: "ask"` asks about every call. Search goes to
    Exa's hosted endpoint by default and needs no key — it runs on a free quota
    counted per address, and `exaApiKey` lifts that. `search: false` leaves the
    tool out; a function of your own replaces the backend, and is also how you
    test without a network.

    ```ts
    const tools = await createToolRegistry({
      sources: [
        builtinToolSource(),
        webToolSource({
          // Yours instead of Exa: any function of this shape.
          search: async (query, { limit, signal }) => {
            const hits = await mySearch(query, limit, signal);
            return hits.map((hit) => ({ title: hit.title, url: hit.url, text: hit.snippet }));
          },
        }),
      ],
      cwd,
      policy,
    });
    ```

    Whatever the backend returns, the tool keeps at most `limit` results
    (5 by default, 10 at most) and 1500 characters of each.
61. **`web_fetch` refuses this machine and private networks, and no permission
    mode opens them.** `localhost`, a host name without a dot, and any address
    that is or resolves to a loopback, link-local or private one are refused by
    the tool itself, at every redirect — `yolo` included. It is not a network
    boundary: while `bash` is allowed the model has `curl`. A redirect to
    another host is not followed either; the result carries `redirect` and the
    model decides. A page over 50 KB goes to `resultsDir` like any oversized
    result (rule 58), and without one it is cut. To test a tool built on it,
    pass `fetch` and `lookup` to `webToolSource`: the first sends requests where
    you want them, the second answers for DNS.
62. **The search key is yours to resolve, like every key.** The core reads no
    environment (rule 36). A host that calls `loadConfig` gets the stored one as
    `loaded.serviceKeys.exa` — the entry `{ "exa": { "apiKey": "…" } }` in the
    credentials file — and puts the variable in front of it itself:
    `process.env[SERVICE_KEY_ENV.exa] ?? loaded.serviceKeys.exa`. A library
    passes its own `exaApiKey` or its own `search`. Pass `exaKeyHint` too — what
    a user of *your* application runs to store a key — or the message about the
    free quota running out can only say that a key would help.
63. **A rule can name a host: `{ tool: "web_fetch", domain: "docs.rs", decision:
    "allow" }`.** It is compared with the host the address *names*, never with
    the address as text — `https://docs.rs@evil.com/` is `evil.com` — in lower
    case and without a trailing dot. `*.example.com` is every subdomain at any
    depth and not `example.com` itself; `*` is every host; a star anywhere else
    is refused when the config loads. Only a call that claims an address can
    match, so an allow for a host never opens `web_search`: that one takes a
    rule for the tool. `hostOf(url)` gives you the same host the rule sees, for
    a prompt of your own that offers "always allow this site".
    `examples/web-and-roots.ts` is rules 57 to 63 in one compiled file: both
    web tools, a results directory beside the session's log, a scratch
    directory in temp with its alias, a host rule, and the search key.
64. **With a classifier answering, the web tools are its to settle — and an
    `ask` rule is not.** `createClassifierApproval` decides `write`, `exec` and
    `network` unless you pass `decides`, so a fetch or a search needs no rule
    and no code of yours to run unattended; the judge reads the address or the
    query against the conversation. A rule that says `ask` is somebody saying a
    person decides: the request carries it as `request.rule`, the classifier
    stays silent, and the question goes on down your chain. With no person in
    the chain it is refused as `unattended`. In a handler of your own, honour
    the same field. If you would rather not have a tool judged at all, that is
    a rule, not a classifier setting: `{ tool: "web_fetch", decision: "allow" }`
    lets it through in every mode. To do so only while the classifier answers,
    build a second policy with that rule added and pick between the two where
    you pick the handler — what "auto" means is your host's to decide.
65. **There is no mode switch in the core; `ask` | `auto` | `yolo` is a dozen
    lines of yours.** "Auto" means a different thing in every agent, so the
    core gives you the parts — `createLayeredPolicy`, `chainApproval`,
    `createClassifierApproval` — and `examples/approval-modes.ts` puts them
    together the way our CLI does. Three things in it compile and pass when
    done the other way. Read the mode when a call needs deciding, in the policy
    and in the handler alike; a captured value needs a second registry to
    change. Build the classifier once, for every mode that can be *reached*,
    not on each switch: it counts its own refusals to know when to hand over to
    a person, and a new one starts from zero. And make `yolo` a policy that is
    reachable only when it was asked for at launch — a handler that approves
    everything lets the same calls through and signs each as a person's
    approval, and a keystroke that arrives at it is a blanket approval nobody
    decided on.
66. **Settings of your own go in the same config files, declared by you:
    `loadConfig({ extend })`.** The core's schema strips keys it does not know,
    so a setting you put in a file without declaring it is never read back, and
    `setConfigValue` refuses to write one. Pass a zod object with your keys —
    the same zod `defineTool` already needs — and they are validated, defaulted
    and typed beside the core's:

    ```ts
    const mine = z.object({ ui: z.object({ wide: z.boolean().default(false) }).prefault({}) });
    const { config } = loadConfig({ project, extend: mine });   // config.ui.wide: boolean
    await setConfigValue(paths, change, { extend: mine });      // the same one, or `ui.wide` is refused as unknown
    ```

    A key the core already has is refused, not replaced. Wrap the two calls
    once, as `apps/cli/src/host-config.ts` does, so no read can miss what a
    write stored.
67. **`defaultEffort` is one of ours, not the core's; `resolve()` never reads
    it.** Which effort applies when nobody chose one is the host's call — not
    every host has profiles, or a default at all. Ours declares the key (rule
    66) and puts it under a profile's own effort and over the provider's:

    ```ts
    const profile = config.models[ref ?? config.defaultModel ?? ""];
    const reasoning = chosen ?? (profile?.reasoning === undefined ? config.defaultEffort : undefined);
    const model = await providers.resolve(ref, reasoning ? { reasoning } : {});
    ```

    `chosen` is what the user or a resumed session asked for (rules 52, 54).

68. **Many turns on one session are `createConversation({ agent, session, store,
    inbox })`, and it does the writing.** It carries the history from one run to
    the next (rule 43), writes each record before the run goes on (rule 20), and
    queues a prompt sent while a run is in flight. A record enters
    `chat.session` only once it is written, and a write that fails ends the run
    with a `turn-error`, so the session in memory is the one a resume reads.
    `send()` settles when the conversation is idle
    again; a failure arrives as a `turn-error` event, because a run the inbox
    started has nobody awaiting it. Every write of one conversation queues behind
    the one before, and a record enters `chat.session` only after it. A
    `store.append` of your own would be written in order too, but the
    conversation would never see it. So **never `store.append` to a session a
    conversation holds**: use `chat.append(records)`. While a run is in flight
    it writes a title, `usage` or `meta` at once and refuses what changes the
    history — a message, a task, a compaction, a system prompt — with
    `conversation/busy`. The conversation uses nothing the core does not export;
    when it does not fit, `run()` is still yours.

69. **Open the conversation before there is a model.** `agent` is optional.
    Without one the conversation holds and writes its session — `/rename` works —
    `send` and `steer` reject with `conversation/no-agent`, and `wake()` does
    nothing; what rang stays in the inbox for the first send. `use(agent)` gives
    the first agent and every later one, which is all `/model` needs.

70. **A line typed during a turn is `steer()`, not a second `send()`.** It
    enters before the model's next call; one that misses the run starts the next
    one. Cancelling is `recall()`, then `abort()`: `recall()` takes back what was
    typed and not yet taken — put it back in the composer — and silences the
    bell. `abort()` alone leaves a steered line to start a run right after the
    cancel the user just asked for.

71. **Background work needs one inbox, created first and handed to both the
    task registry and the conversation.** `createTaskRegistry({ dir, inbox })`,
    the same `tasks` to `createToolRegistry`, the same `inbox` to
    `createConversation`. With two inboxes nothing fails: tasks end, and the
    notice never arrives. Waking is the conversation's own: a task that ends
    starts a run, also while nobody types. A host that answers one prompt and
    leaves passes `wake: false` — `wraith run` does — or a run woken just before
    `close()` is paid for and cut short; `chat.wake()` stays there for a host
    that wakes on its own terms. `examples/background-tasks.ts` is the whole
    wiring.

72. **A tool of yours goes to the background with `background: true`.**
    `execute` stays an ordinary function; `context.signal` is then the task's, so
    it fires on `task_stop` or when the host closes the registry — not when the
    user cancels the turn that started it. The model gets a task id at once and
    the result as a message when the task ends. `background: { always: true }`
    is for work that takes minutes by nature: every call is deferred and the
    model is offered no flag. A registry given such a tool and no `tasks`
    refuses to be built, because in the foreground the call would hold its turn
    with nothing saying why. `taskId` lets a call carry on under the id of an
    earlier task, so work that goes in rounds keeps one name.

    With `tasks` the registry adds two tools of its own: `task_stop`, and
    `task_wait`, which returns when something worth a run is in the inbox — a
    task ended, the user wrote — when nothing is left running, or when its time
    is up. It carries no report: the loop delivers what arrived right after.
    A conversation that wakes itself needs no waiting; a host that answers and
    leaves does, or the model's only way to see a result is to end its turn.

    A tool that starts an agent of its own takes that agent's tools from
    `context.delegate({ allow, deny, tasks })`: the registry's tools under
    fewer names, with the same policy and the same single queue of approval
    questions. `tasks: { id, inbox }` gives the other agent background tasks of
    its own, logged in a folder of the registry's and announced to that inbox;
    `tasks.list()` shows them with `owner`, and stopping the task `id` stops
    them too.

73. **On the way out: `tasks.close()`, then `await chat.close()`.** Closing the
    registry stops what is left and puts its `stopped` records into the inbox;
    closing the conversation writes them. In the other order the session never
    says the tasks were stopped. `stopRunningProcesses()` (rule 56) is still
    yours on every way out.

74. **A resumed session says which tasks the last process left behind:
    `tasks.recover(records)`.** A task whose process died with the host has a
    start in the log and no end. Give the registry the session's records — the
    ones you read to show the history, so the log is read once — and it puts a
    `lost` record for each such task into its inbox; the model hears it with the
    next turn instead of waiting for a server that is gone. A task the registry
    itself ran is never called lost, so a host that keeps tasks across
    conversations may call it on every reopen, and a second call says nothing
    twice.

75. **On Windows, a stopped `bash` call takes everything it started — give the
    helper a home: `builtinToolSource({ cacheDir: paths.cacheDir })`.** Git Bash
    loses the parent link of whatever a script like `npm` starts, so killing the
    tree by parent PID left `npm run dev` serving after its stop. The core runs
    the command inside a job object instead, through a small helper it compiles
    once with the C# compiler Windows ships with. `cacheDir` only says where that
    file lives; without it the helper goes to temp and works the same. Where it
    cannot be built or run, commands still run and a stop falls back to
    `taskkill`; `jobRunner(cacheDir)` and `describeJobRunner()` say which, for a
    `doctor` of your own.

76. **MCP servers are `createMcpServers(servers, { cwd, env })`, made once per
    process, and `mcp.toolSource()` goes into each registry.** An entry is the
    shape Claude Code and a server's README use: `command`, `args`, `env`, `cwd`
    for a process; `url`, `headers` for a server at an address. Closing a
    registry leaves the servers running — you rebuild registries on a model
    change, and servers would restart each time — so `await mcp.close()` is
    yours on the way out, after the registry. Connecting is not waited for;
    `mcp.settled()` is for a listing, never for a turn. `examples/mcp.ts` is
    the whole wiring.

    ```ts
    const mcp = createMcpServers(
      { docs: { url: "https://docs.example/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } } },
      { cwd, env: process.env, jobDir: paths.cacheDir },
    );
    const tools = await createToolRegistry({ sources: [builtinToolSource(), mcp.toolSource()], cwd, policy });
    ```

    **A server that asks for a sign-in waits until you start one.** Give
    `createMcpServers` an `auth` store — `fileMcpAuthStore(dir)`, which locks
    its files because a refresh token works once, `memoryMcpAuthStore()`, or
    your own `McpAuthStore` — and such a server shows as `needs-sign-in`, never
    starting a browser by itself; without a store it is `failed`, saying so.
    `mcp.signIn(name)` registers a client if the server lets it, listens on
    127.0.0.1 and gives you `url`: opening it is yours, since only you know
    where the person is. `done` settles once the tokens are stored and the
    server connected again. An address pasted by somebody whose browser is on
    another machine, or one your own callback route received
    (`signIn(name, { redirectUrl })`, then `complete(request.url)`), goes to
    `signIn.complete(address)`; a wrong one fails that call and the sign-in
    keeps waiting. Expired tokens are refreshed on the next 401; a refused
    refresh puts the server back to `needs-sign-in`. An entry with its own
    `Authorization` header is never signed in. `examples/mcp-sign-in.ts` is the
    whole of it, the pasted address included.

    ```ts
    const mcp = createMcpServers({ linear: { url: "https://mcp.linear.app/mcp" } }, { cwd, env, auth: fileMcpAuthStore(dir) });
    await mcp.settled();
    if (mcp.status()[0]?.state === "needs-sign-in") {
      const signIn = await mcp.signIn("linear");
      console.log(`Open ${signIn.url}`);
      await signIn.done;
    }
    ```

77. **MCP tools are not on the model's list; `search_tools` and `call_tool` are.**
    A source with `onDemand: true` keeps its tools in the registry's catalog, and
    the registry adds the two tools that reach them. Not `tool_search`, and do
    not give a tool of your own that name: `@ai-sdk/openai` sends a call named
    so as OpenAI's own tool search item, without its arguments, and the Codex
    backend rejects every request of the session. Before every model call the
    loop asks `onDemandTools()` and, when the names changed, adds them to the
    conversation as a host message — never to the tool list or the system
    prompt, which open every request and would cost the prompt cache. A server
    that connects mid-turn is named at the next step. **If you wrap the
    registry in a runner of your own, pass `onDemandTools` on**: without it
    nothing fails, and the model never hears of a single MCP tool. To draw the
    notice as one line, `onDemandNames(message)` reads the names back out of it.

78. **A call through `call_tool` is judged as the tool it names.** The policy,
    the approval card, the classifier and the log see `mcp__docs__search`, not
    `call_tool`, so a rule is written for that name: `{ tool: "mcp__docs__*",
    decision: "allow" }`. Every MCP tool is `exec`, so `ask` asks about each
    call; `path`, `command` and `domain` rules cannot match one, because a
    server does not say what it touches — a filesystem server can write outside
    the workspace, and only the question stands in its way. `readOnlyHint` from
    the server decides one thing: whether calls may run side by side.

79. **The environment is yours to give, and a server gets little of it.** The
    core reads none (rule 36). `${VAR}` and `${VAR:-fallback}` in an entry are
    filled in from `env`; a variable that is not set and has no fallback stops
    that one server, with the name in the reason. A process server inherits
    only `PATH`, `HOME`, `TEMP` and the few others a program needs, plus the
    entry's own `env` — never the API keys in your process.

80. **A bad entry stops one server, not the program.** Both a command and a URL,
    a header for a command, `type: "sse"`, a server that exits at start: each
    shows as `failed` in `mcp.status()` with a reason, and for a process the
    end of its stderr. A server that drops later is `failed` too, its tools
    leave the catalog, and a call to one returns `mcp/unavailable` to the
    model. `mcp.reconnect(name)` tries again; `mcp.update(servers)` starts what
    is new, stops what is gone and restarts what changed.

81. **Any source of yours can be on demand: `onDemand: true`.** Its `list()` is
    then asked before every model call, so make it cheap — answer from memory,
    not from the network. A name that clashes with a listed tool is skipped
    with a warning, not thrown, since these come and go.

82. **`parallel: true` in `defineTool` lets calls overlap once nobody has to be
    asked.** Absent, it is true for `safe` and `read` only, which is what every
    tool did before. It never skips a question: a call the policy asks about
    runs alone whatever the flag says. A write marked parallel can race
    another call of itself — that is the promise you make by setting it.

83. **An image goes in as `attachments`, and getting it is the host's only
    job.** `send`, `steer` and `run` take a string or `{ text, attachments }`;
    no attachments, or an empty list, is the plain text it always was. An
    attachment is `{ data, mediaType }` with `data` in base64, the one form the
    log and every vendor keep. Bytes from a clipboard or a file go through
    `imageFromBytes(bytes)`, which reads the type from the header and refuses
    what a vendor would. Everything after that is the library's: checking,
    storing, each vendor's format, the token estimate.

    ```ts
    const shot = imageFromBytes(await readFile("screenshot.png"));
    await chat.send({ text: "what is wrong here? [Image #1]", attachments: [shot] });
    ```

    A bad attachment rejects `send` with `attachment/unsupported-type`,
    `attachment/too-large` or `attachment/invalid` before anything starts.
    `queued`, `recall()` and `turn-start` hand back `{ text, attachments }`, so a
    cancelled prompt goes back into the composer with its images.

84. **Tell the user what the catalog says before images go out.**
    `imagesNote(agent.model)` is a sentence when the catalog says the model
    takes no images, or does not know the model, and `undefined` when it says
    yes. A model the catalog says takes none is told, in place of each image,
    that one was left out; one it does not know gets the images, and some
    servers drop them without a word. That is why the note exists.

85. **A tool returns an image with `context.attach(image)`, beside its
    `output`.** `read_file` does this for PNG, JPEG, GIF and WebP, and an MCP
    tool's image goes the same way. A context you build by hand needs `attach`
    as it needs `showChange`.

86. **A provider whose API has no room for an image in a tool result says so:
    `imagesInToolResults: false`.** Chat Completions allows only text in a `tool`
    message, and the SDK would send an image there as base64 text, with no
    error and at full token price. With the flag, the loop moves those images
    into a message after the results, in the request only; the log keeps them
    in the result. `openaiCompatible` sets it; for `fromAiSdk(name, sdk,
    { imagesInToolResults: false })` it is yours to set, after checking how the
    adapter sends a tool result with a `file` part.

87. **An agent starts agents through `createSubagents({ agents, model })`,
    whose `toolSource()` goes into the registry beside `tasks`.** It adds
    `subagent` and `send_message`. Neither blocks: a call returns the agent's
    id at once, and the agent's report arrives through the inbox as a task's
    end, so the wiring of rule 71 is all it needs. The model waits with
    `task_wait` when it has nothing else to do, and stops an agent with
    `task_stop` and the same id. A registry given these tools and no `tasks`
    refuses to be built. `examples/subagents.ts` is the whole wiring.

88. **A kind of agent is data: `{ description, system, tools?, model?,
    reasoning?, maxSteps? }`.** `builtinSubagents` has two, `general` and a
    read-only `explore`; spread it and add your own. `tools` are names, as
    globs, out of the registry's own: an agent gets a narrower scope of your
    registry (rule 72), never a second one, so your policy and your approval
    handler cover it and its questions wait their turn behind your agent's. An
    agent never gets the two tools that start agents.

    People can write kinds of their own as files: `loadSubagents(dirs)` reads
    one `<name>.md` each, with `key: value` lines between two `---`
    (`description`, and optionally `tools`, `model`, `reasoning`, `maxSteps`)
    and the role under them, and returns the same data plus the files it could
    not use, each with a reason to show. Later directories win. Pass
    `paths.userAgentsDir`, then `paths.projectAgentsDir` from the paths
    `loadConfig` returned: for a project you loaded untrusted that one is
    `undefined`, because a file there is a role the repository's author gives
    an agent with your user's tools.

89. **`model` is what agents run on; `models` lets the model choose.** With a
    provider registry in `models`, `subagent` has `model` and `reasoning`
    parameters and a kind of agent may name its own; without it the parameters
    do not exist, and a kind that names a model is refused when you call
    `createSubagents`. The names of your models are never put into the tool's
    description, which opens every request: a wrong name comes back as the
    call's error.

90. **Give agents the rest of what you gave your own agent, or they run
    without it.** `environment: (model) => environmentBlock({ cwd, paths,
    model: model.modelId })` puts the workspace into an agent's prompt after
    its role. `maxSteps` is their step limit. They compact their history with
    their own model unless `compaction` says `false` or names a cheaper one.

91. **An agent's session goes where `store` says; without one it lives in
    memory.** For sessions in files, `subagentSessionStore({ dir, parentId })`
    keeps them in a folder beside the parent's log: they are not listed among
    sessions, and deleting the parent removes them. A session's header says
    `source: "subagent"` and names its `parent`; `send_message` to an agent
    this process did not start reads its session back from the store, and
    refuses one whose parent is another session. In a store of your own, keep
    them out of whatever lists sessions to resume.

92. **What an agent does is on `subagents.subscribe`, not in your agent's
    events.** Each event comes with the agent's id and carries the asking
    run as `parentRunId`. `subagents.list()` says who is working. On the way
    out, `await subagents.close()` before `tasks.close()` (rule 73).

93. **A session's total already includes its agents; do not add theirs to it.**
    An agent's tokens are in its own session, and they also reach the session
    that started it: with the report, as a `usage` record the loop writes where
    the task's ending is delivered, or with the tool's result when the agent
    answered at once. `run-finish.usage` of the run that hears a report
    includes it. A tool of yours that calls a model the same way says so with
    `context.task.spend(usage)`, and is billed by the same road.

---

## 5. Driving the CLI instead of linking against it

If the calling program is not TypeScript, or you simply want the agent as a
subprocess, `wraith run --json` is a supported interface rather than a fallback.
It writes **one `AgentEvent` per line** — the same contract section 2 renders in
process — so everything above still applies. Complete example:
`examples/cli-stream.ts`.

```bash
wraith key set openrouter                       # asks for the key, echoes nothing
wraith key list                                 # which source wins, never the key
wraith key set exa                              # optional: lifts web search off the free quota
wraith login codex                              # sign in with ChatGPT; adds the provider if missing
wraith logout codex                             # forget that sign-in
wraith mcp add linear --url https://mcp.linear.app/mcp
wraith mcp login linear                         # a browser sign-in; over SSH, paste where the browser ended up
wraith run "add a test for parseArgs" --json
echo "what changed?" | wraith run --json        # prompt on stdin
wraith run "and now fix it" --session <id>      # continue that conversation
wraith sessions                                 # title, model and spend per row
```

One setting at a time, without opening an editor:

```bash
wraith config set defaultModel openrouter:openai/gpt-5           # this project only
wraith config set --user defaultModel openrouter:openai/gpt-5    # every project
wraith config set permissions.classifier.enabled true    # a boolean, not "true"
wraith config set defaultModel --unset
```

A model belongs in the `--user` form unless one repository really needs its own:
kept per project, every other directory starts with none. `/model` in
`wraith chat` writes the same user-level key when a row is taken with `Enter`
(`Ctrl+S` switches for the session only), and `--model` never writes anything.

The value is parsed as JSON and falls back to a plain string, so `true` is a
boolean and `3` is a number — the alternative writes `"true"` into the file and
fails the *next* start, long after the command that did it. It writes your
personal layer (`.wraith/config.local.json`, or `~/.wraith/config.json` outside
a project), never the team's committed `.wraith/config.json`, and it prints the
file it changed. Run from the home directory, there is no project: the
`.wraith` there is your own, so the setting goes to `~/.wraith/config.json` and
every directory sees it. API keys are not settings and are refused here; they have
`wraith key set` and a file of their own.

**Where the key comes from, in order:** `OPENROUTER_API_KEY` (or whatever
`apiKeyEnv` names), then `~/.wraith/credentials.json`, then a key written into a
config file. The environment winning means `KEY=… wraith run` works in CI and in
a container, and it also means an old `export` in your shell profile beats a key
you just stored — `wraith key list` exists to make that visible rather than
mysterious, and it warns when the winning variable is declared by a `.env` inside
the project, because that file is one `read_file` away from the model.

Five rules that are not obvious from the output:

1. **The session id is announced once, on `run-start`.** Keep it if you intend a
   second turn; there is no way to ask for it afterwards except by listing
   sessions. In text mode it goes to **stderr**, so `wraith run "…" > out.md`
   leaves a clean document.
2. **`--continue` is for people, `--session <id>` is for programs.** `--continue`
   picks the most recent `run` session started in this checkout — from any of
   its subdirectories, never from another worktree — which is convenient at a
   terminal and racy in a script that runs twice at once. Pin the id.
3. **Exit codes mean different things.** `0` fine, `1` the run failed and might
   not next time, `2` the invocation or configuration is wrong and retrying will
   not help, `130` interrupted. Retry on `1` only.
4. **With stdin not a terminal, nobody can approve anything.** No handler is
   installed, so a call the policy wants to ask about comes back refused, with
   `decidedBy: "unattended"` — deliberately distinguishable from a person saying
   no. Give the run a policy that allows what it needs, or `--yolo`.
5. **Nor can anybody trust the project.** A workspace with its own
   `.wraith/config.json` (or `WRAITH_*` in a `.env`) is loaded without those
   settings, with one line on stderr saying so. Run `wraith trust` once in it,
   or pass `--trust` for a single run. `wraith trust --revoke` undoes it; the
   answers live in `~/.wraith/trusted.json`, one per repository, so a worktree
   of a trusted repository is not asked about again.

Two processes must not write one session at once, and `--session <id>` makes
that a single `&` away. The file store detects it for a process that has
already written to the session, such as a chat that stays open: its next
append fails with `session/concurrent-write` rather than interleaving two
conversations into one log. A process that appends once, as `wraith run` does,
has nothing to compare against. Its turn lands after the other one, complete,
but built on a history that did not include it.

### Checking the environment before trusting it

`wraith doctor` reports what this machine can actually do, and **exits 2 when
something is missing** — so an installer or a CI step can branch on it instead of
a person reading it.

```bash
wraith doctor || echo "something is missing above"
```

It is not `config show` with nicer formatting. `config show` prints settings;
this prints *state*: which bash was found and how, which ripgrep is in play and
whether it runs, which source each provider's key came from (never the key),
whether web search is on and on whose quota, how old the model catalog is, and
which directory is being treated as the project. It also warns about a `.env` holding a provider key in the project
root — that keeps working, which is exactly the problem: the file sits inside
the workspace the agent reads without asking.

The reason it exists is that "the binary starts" is true on a machine where two
of the nine tools are dead. Without git there is no bash on Windows; without a
key nothing runs; and both failures are silent until the model trips over them.

### Letting a model answer instead of a person

In the library it is two lines — `createClassifierApproval({ model })`, then
pass it as `approval` to the registry; everything else has a default.
`examples/minimal-approval.ts` is exactly that and nothing more;
`examples/custom-approval.ts` adds a chain, a handler of your own and a cheaper
model for the judge; `examples/approval-modes.ts` makes it one of three modes a
user can switch between while the agent works (rule 65).

From the CLI it is a flag. `--auto` puts the classifier in front of the human
for one run; `enabled: true` in config does the same without the flag. What it changes is who answers, never
what may be done — a call the policy denies is settled before the classifier is
consulted.

```bash
wraith run "clean up the stale branches" --auto
wraith tools call bash '{"command":"git push --force"}' --explain --session <id>
```

`--explain` prints the verdict and runs nothing. Give it `--session <id>`:
without a conversation it is judging a bare command, which is the one thing this
design says cannot be decided, and it says so in its output rather than pretending
otherwise.

The configuration everyone arrives at after the first bill — judge the shell, do
not pay a model to look at every edit:

```json
{
  "permissions": {
    "mode": "ask",
    "workspaceWrites": "allow",
    "classifier": { "enabled": true, "model": "cheap", "decides": ["exec"] }
  },
  "models": { "cheap": "openrouter:anthropic/claude-haiku-4.5" }
}
```

That is two settings from two different layers, and they are not
interchangeable: `workspaceWrites` decides what is asked about at all,
`decides` decides what the classifier is allowed to settle. The default is
stricter — `"ask"` with `decides: ["write", "exec", "network"]` — because the one measured
weakness of the deployed version of this design is exempting in-project file
edits from review, and an agent denied its usual shell will reach for the file
tools instead.

Three more things worth knowing before turning it on:

1. **It is a sieve for overeagerness, not a lock against an adversary.** The
   published sensitivity for this mechanism is around 83% on real overeager
   actions, and considerably worse on tasks where the user's authorisation is
   vague. What stops an adversary is the policy, the workspace boundary, and the
   fact that a `deny` never reaches the classifier at all.
2. **A refusal is not a prompt.** It goes back to the model as a tool result and
   the model looks for another route. Only a session that collects three
   refusals in a row, or twenty in total, hands the decision to a person.
3. **It costs tokens and milliseconds per call.** Every verdict is written to
   the session as an `approval` record — decision, author, reason and what
   deciding cost — so `wraith sessions show` tells you afterwards what the
   judging was worth. Read it once before deciding whether `decides` should
   include `write`.

---

## 6. Building an interactive front end

`run()` is one prompt in and one stream of events out. A conversation is many
of those on one session in one process. Five rules cover it, and
`createConversation` (rule 68) keeps the first two for you;
`examples/chat-loop.ts` is all five with no screen attached, and our own TUI is
that file with a frame around it.

1. **Records to the store as they come** (rule 20), **history from what was
   written** (rule 43). The conversation does both; a host that drives `run()`
   itself does them by hand.
2. **Input during a turn steers; it never blocks.** A turn takes minutes. A
   composer that stops accepting characters while one is in flight is worse than
   having nowhere to put them — `steer()` takes the line into the run in flight
   (rule 70).
3. **Do not add anything up in the status bar.** `usage` on `step-finish` and
   `run-finish` accumulates *within a run*. The session's spend comes from the
   store's own summary, and the context percentage from `contextUsage()`. A bar
   that sums is a second place computing the same number, and the two disagree
   exactly while somebody is looking at it.
4. **Cancelling is already safe.** An abort in the model stream lands before the
   assistant message is added; an abort inside a tool produces `tool-error`, and
   a `tool-result` is still built for every call of the step — so the history is
   never left holding a `tool_call` with no answer, which no provider would
   accept. Adding "cleanup" after a cancel breaks that.
5. **Anything a user can change mid-turn has to be read mid-turn.** The
   permission mode is the one that bites. `createToolRegistry` asks the policy
   and the approval handler on *every* call, so a host that hands it a policy
   reading a live setting — and a handler that asks which mode it is in when the
   question arrives — can switch modes while the agent is working. A host that
   bakes the mode in has to build a second agent to change it, and building the
   second one closes the tool registry the running turn is using. The seam costs
   one thunk instead of one boolean. `examples/approval-modes.ts` is that seam
   with all three modes on it.

   A permission granted from the question itself — "always allow this command"
   — is the same problem, and
   `createLayeredPolicy(config.permissions, () => overrides, { cwd })` is its
   seam: it answers from the config until the session says otherwise. The
   session's rules are **added** to the config's, never put in their place, so a
   grant cannot drop a `deny` somebody wrote down. `overrides` must return a
   **new object** whenever anything changes: the composed policy is remembered
   by that object's identity, and a mutated one goes on answering from before
   the change.

Two things about approvals specifically. The handler is where a screen plugs in:
park a promise, resolve it from a card, and keep that card modal. One card is
enough: a registry never has two questions open at once, so calls running side
by side wait for the handler in turn. While the card is open, every key
belongs to the question, and a letter that both answers and
types into the composer has no predictable meaning. (We answer ours from a
cursor and `Enter` for that reason: a keypress that lands nowhere then moves a
cursor at worst.) And if you are also rendering `AgentEvent`s,
pass `approvalsPromptedElsewhere: true` to `formatEvent`, or every question
appears twice: once live, once as the event that says it was asked.

If you cancel a turn while a card is open, refuse the card as well. Aborting
alone leaves the tool call waiting on a question nobody is going to answer.

A model can think for a minute without a word reaching the screen, and silence
reads as a hang. The events say what the turn is doing, step by step:
`step-start` means a request is out; `response-start` means the first chunk of
its answer arrived, before which nothing has come back from the provider at
all; `reasoning-start` and `reasoning-end` bracket reasoning; `tool-input-start`
names a call whose arguments are still streaming, which for a large write takes
a while; `tool-start` names one that runs. Reasoning is announced only when the
provider announces it — encrypted reasoning through OpenRouter has no start —
and a start the run never closes, because it was cancelled or failed, ends with
the step. The clock between those events is yours to tick. The length of the
turn is not: `run-finish.durationMs` is the reading the run's `finish` record
keeps, so a resumed session can end each turn with the same number the live
one showed.

Text and reasoning arrive in parts, and a part is `(step, index)`: the step,
and the part's place among that step's text and reasoning parts in the order
they started. The SDK's own ids name a part only within one request and come
back in the next step, so they never leave the loop. `text-start` opens a part,
every `text-delta` carries its `step` and `index`, and `text-end` closes it with
the part's whole text; reasoning works the same way, and its end is empty when
the reasoning came encrypted. Every start gets exactly one end, also when the
stream breaks off inside a part, so a bubble opened on a start always closes. A
screen draws from the deltas; a host that wants finished pieces — a bot posting
to a chat, a server storing messages — can read the ends alone. Key parts by
both numbers rather than assuming one closes before the next opens.

A host that wants only the answer reads `run-finish.text`: what the run's last
step said, without the remarks earlier steps made between tool calls. A run cut
at the step limit ends on a step that called tools, so its text is whatever came
before those calls and may be empty. A run that was cancelled or failed sends no
`run-finish` at all.

Switching a live process to another session — a picker, a `/resume` — is more
than swapping `Session`. The run keys its own requests by the session it is
given, but the classifier's and the titler's fields were built from the old
id, so build a new agent and close the old one, or the judge routes the new
conversation under the old key. Take the history from `store.get(id)`, and take the prompt history your
`↑` key walks from the same place: otherwise the composer offers prompts from a
conversation the user has just left.

If you take the mouse for the wheel, you take the terminal's selection with it —
no protocol reports the wheel alone. Holding Shift gives the selection back, but
it selects *cells*: the chrome down the side comes with the text, and a wrapped
paragraph arrives as one line per row. Our frame selects places in the text
instead (a line index and an offset into its plain text), which is cheap once
the transcript only grows at its end and every drawn row remembers the line it
was wrapped from. Three clipboard rules cost somebody else a bug report each:
write the clipboard **once** per copy (a terminal writing it through OSC 52 and a
native tool writing it again leaves it empty over RDP), base64 the **UTF-8
bytes** when you do use OSC 52, and report an OSC 52 copy as unconfirmed —
terminals never answer it.

Finally, if your front end takes the alternate screen, it owes the user a way
back to the text. There is no `Ctrl+F` in there and no native scrollback, so the
conversation only exists in the rows you happen to be drawing. Two escapes cover
it — writing the whole thing where the terminal's own scrollback keeps it, and
handing it to `$EDITOR` — and both need the screen back first, which means
unmounting the tree, doing the work, and mounting it again. That is the same
manoeuvre as switching renderers, so it is worth having one place that does it.
Take the text from what you have been drawing rather than re-rendering the
session: a second road to the same words is a second thing to keep in step.

---

## 7. Antipatterns

Each of these compiles, runs, and is wrong.

**Building an agent with no capabilities and expecting compaction.**

```ts
const providers = registryFromConfig(config, { env: (n) => process.env[n] });
// no `capabilities` → every lookup answers null → no contextLimit → no compactor
```

Without an injected `ModelCapabilities` the registry uses the permissive default,
which knows nothing about every model. Nothing fetches, nothing errors, and the
agent runs happily until a long session exceeds the window and the provider
rejects the request. Wire `createModelsDevCapabilities`, or decide in your own
code that this host has no compaction and write that decision down.

**Reaching for `refresh()` when you meant `load()`.**

```ts
await capabilities.refresh();   // conditional HTTP request, every process start
```

`load()` reads storage and never touches the network; `refresh()` is the one
that calls out. A short-lived process that calls `refresh()` on every start pays
a round trip each run. Call `load()` on the start path and `refresh()` from a
command, a schedule, or when `isStale()` says so.

**Giving the catalog's storage a file path instead of a port.**

`CapabilityStorage` is `read(): Promise<string | null>` and
`write(text): Promise<void>` on purpose. A path would work for a CLI and exclude
Redis, S3 and a KV store — which is what a serverless host needs, because its
disk dies with the container.

**Treating an allowlist as a sandbox.** See rule 14. The command analyser splits
and downgrades; it does not confine. A tool that runs commands is a tool that
runs commands.

**Retrying a call the policy denied.** The refusal comes back as a tool result
with `Do not retry`. A model that loops on a denied call burns the step budget
and ends the run with nothing done — which is why the system prompt says so
explicitly, and why your own prompt should too if you replace ours.
