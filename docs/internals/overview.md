# Architecture

Wraith is an agent library first. `@wraith-ai/core` holds the agent: the model call loop,
providers, tools, permissions, sessions and configuration. The `wraith` CLI and its TUI are
its first consumers, not its owners. The same core is meant to run behind an HTTP server, in
a worker or under an eval harness without changes.

The rule everything else follows: **the core does not know a terminal exists.** It never
prints, never exits the process, never colours text. It emits a stream of typed events; the
CLI prints them, the TUI renders them, a server would push them over SSE.

## Packages

```
        apps/cli ──────────┐
            │              │ (dynamic import)
            ▼              ▼
      @wraith-ai/ui-kit    apps/tui ──► ink, react
            │              │
            └──────┬───────┘
                   ▼
             @wraith-ai/core
                   │
        ┌──────────┴──────────┐
        ▼                     ▼
  agent/ + providers/     rest of core
  ──► ai, @ai-sdk/*,      (no AI SDK imports)
      @openrouter/*
```

- **`packages/core`** — the agent. Public API leaves through `src/index.ts`, plus
  `@wraith-ai/core/snapshot` for the bundled model catalog. It exports what a host uses and
  what a part it replaces needs (its own conversation, compactor, tool runner, session
  backend), the names a host compares against, and the defaults an option overrides. Helpers
  that only the core's own code calls stay out: once exported, changing one breaks a host.
- **`packages/agents`** — ready-made agents built only from core's public API.
  `createCodingAgent` is the agent `wraith` runs without the terminal: what it needs and core
  lacked (`parseConfig`, `readTrust`, `approvalModes`) was moved into core rather than written
  here, so the preset and the CLI cannot disagree. No AI SDK, no `Bun.*`, no terminal.
- **`packages/ui-kit`** — turns events, sessions, markdown and diffs into ANSI text. Imports
  only types from core and does not depend on React, so the CLI (stdout) and the TUI
  (inside `<Text>`) share one formatter. **Not a public API**: it draws what our CLI and TUI
  need, the way they need it. A host builds its own presentation on core, and everything a host
  must understand — errors, image descriptions, notes for the user — comes from core.
- **`packages/testing`** — scripted models, a fake terminal, temp directories, event
  collection. Depends only on core and `ai/test`.
- **`apps/cli`** — the `wraith` command. Assembles an agent from config (`assemble.ts`) and
  owns everything a host decides: the approval mode, the trust question, where files live.
- **`apps/tui`** — the Ink front end behind `wraith chat`. Exports `startTui()` and does
  nothing on import, so `wraith run` in a pipe never loads React.

## Layer rules

`packages/core/test/layers.test.ts` enforces these; a violation fails the suite.

- AI SDK imports (`ai`, `@ai-sdk/*`, `@openrouter/*`) only in `core/src/agent/` and
  `core/src/providers/`. A new SDK major touches two directories, not the codebase.
- No `console.*` or `process.exit` in core. `process.env` is read only by
  `core/src/config/load.ts`; everything configurable goes through one zod schema.
- No `Bun.*` in `packages/*`. They use `node:` APIs only, which Bun implements and compiles
  into the binary at no cost, and which keeps core usable from Node hosts (Next.js route
  handlers, editor extensions, serverless functions). `Bun.*` is fine in `apps/*`.
- `node:fs` and `node:child_process` only in `core/src/tools/`, `core/src/config/` and
  `core/src/session/file-store.ts`, and nothing outside that list imports from it. That list
  is exactly what a portable build would drop, so splitting the package later is a
  `package.json` change.
- No React or Ink in `packages/*`.

`packages/core/test/comments.test.ts` keeps comments short and free of references to
documents the repository does not hold.

## Ports and adapters

Everything that touches the outside world — disk, network, clock, the user — goes through an
interface defined in core and implemented outside it. There are no singletons: config,
session store and logger are passed explicitly, so one process can run many independent
agents (one per user of a web app, or a sub-agent inside a run).

The seams a host plugs into:

| Seam | What it decides |
| --- | --- |
| `ProviderFactory` | how a provider entry in config becomes a model |
| `ToolRunner` | which tools the model sees and how a call is executed (policy, approvals) |
| `ApprovalHandler` | who answers "may this call run?" — a person, a classifier, nobody |
| `SessionBackend` | where session records are kept; `createSessionStore(backend)` does the rest (`createFileSessionStore`, `createMemorySessionStore`) |
| `Compactor` | when and how a long history is folded |
| `Inbox` | what enters a run from outside between model calls |

The using-wraith skill (`wraith-skills/using-wraith/SKILL.md`) states the rules for code built on core; `examples/` holds files that compile.

## We own the tool loop

The AI SDK offers `ToolLoopAgent`. We do not use it. Tools go to the model **without
`execute`**: the SDK validates the arguments against the zod schema, returns typed tool
calls and ends the step. Executing the call, appending the result to history and calling the
model again belong to `agent/loop.ts`. The SDK documents this as the manual agent loop.

What this buys:

- approvals without the SDK's two-phase protocol — an unapproved tool simply does not run,
  and a denial returns to the model as the tool's result instead of ending the run;
- full control of the message array: compaction, injected host messages, exact resume;
- steering in flight: abort mid-stream, keep the partial answer, take a message typed while
  the model works before the next call;
- a narrow dependency on the most stable part of the SDK: one call in, a stream of deltas and
  tool calls out. Provider quirks, SSE parsing and JSON repair stay in the SDK.

The cost is the loop body and building `tool` result messages ourselves (`agent/messages.ts`,
covered by unit tests: ordering, `toolCallId` pairing, merging parallel calls).

The fallback is named: if the manual loop ever becomes a burden, go back to the SDK loop with
each tool's `execute` wrapped in the approval check. Only `agent/loop.ts` changes; events,
permissions, tools, sessions and every front end stay as they are.

## One run, end to end

```
host (CLI/TUI)                 core run()                       AI SDK → provider
   │ run(agent, { session, prompt })
   ├──────────────────────────►│
   │◄── run-start              │
   │◄── step-start             │
   │◄── compaction             │ (when history no longer fits)
   │                           │ streamText({ tools without execute })
   │                           ├──────────────────────────────────►│
   │◄── text-delta ×N          │◄── deltas + tool calls ───────────┤
   │◄── tool-call              │
   │◄── tool-approval-request  │ (when the policy says "ask")
   │◄── tool-approval-resolved │
   │◄── tool-start             │ we execute the tool
   │◄── tool-result            │ and append the result to history
   │◄── step-finish            │
   │                           │ repeat until a step has no tool calls
   │◄── run-finish             │
```

`run()` is an async generator of `AgentEvent`s. Everything the run adds to the session leaves
as a `record` event before the loop's next event, and the host writes each one before pulling
more. **The loop stores nothing itself.** The generator returns a `RunResult`: how the run
ended and what it cost, nothing a host must store, so `for await` loses nothing that matters.

**A host that stops reading ends the run.** The loop moves only when the host pulls, so a host
that left could never receive the rest; `run()` aborts its own signal, joined to the host's
with `AbortSignal.any`, and the model's request and the running tools stop. Closing the
generator alone is not enough: the SDK hands out `fullStream` as one branch of a tee, and
cancelling one branch leaves the request open. pi, Codex, gemini-cli and opencode stop a run
only when told to, because their loops run whether or not anyone reads.

A run stops on a step without tool calls, on `maxSteps`, on an abort signal, or on a
`stopWhen` condition built from `agent/stop.ts` (step count, a named tool was called, a token
count, `anyOf`). All are ours and testable without a model. `maxSteps` is checked by the loop
itself and ends a run as `max-steps`; `stopWhen` is only what the host gave and ends it as
`stop`. A default condition made from `maxSteps` was a copy of it: spreading an agent with a
higher limit kept the old one.

`createConversation` is the layer most hosts want: one session, `send` for a new turn,
`steer` for a line typed during a turn, `recall` to take typed lines back, an inbox that
wakes the model when a background task finishes, and serialised writes to the store.
`wraith run` and the TUI both stand on it.

## Events are the contract

`AgentEvent` (`core/src/events/types.ts`) is what every front end depends on, so it changes
deliberately:

- every event is plain JSON — no classes, `Error` or `Date` — so `JSON.stringify(event)` is a
  ready SSE payload and the `--json` output format;
- every renderer ignores unknown event types, so adding one breaks nobody; removing a field
  breaks everybody;
- `parentRunId` has been on every event from the start, so sub-agents can be told apart
  without a breaking change;
- a front end never parses model output itself.

## Application identity

The user-facing name comes only from `APP_NAME` in `core/src/app.ts`: the `.wraith/`
directories, `~/.wraith/`, `WRAITH_*` variables. A product built on core passes its own
identity through `defineApp()` and every path follows. Never hardcode the name elsewhere.
