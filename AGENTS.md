# Wraith

Wraith is a general-purpose AI agent: TypeScript, Bun, AI SDK 7, any provider. The agent is a
library, `@wraith-ai/core`; the `wraith` CLI and its terminal UI are its first consumers. The
same core is meant to run behind a server, in a worker or under an eval harness, and the CLI
ships as a single executable built with `bun build --compile`.

## Principles

- **The core does not know a terminal exists.** It emits typed events; hosts print, render or
  stream them. No `console`, no `process.exit`, no colours, no React in `packages/core`.
- **We own the tool loop.** Tools go to the model without `execute`; running a call, approving it
  and appending its result belong to `agent/loop.ts`.
- **Seams over features.** A subsystem lands when something in the code needs it. A core you can
  read in an hour matters more than the feature count.
- **Nothing fails silently.** A missing binary, a skipped setting, an unknown price or a classifier
  that did not answer is said out loud, never replaced by a quiet default.

## How it works

`run(agent, { session, prompt })` is an async generator of `AgentEvent`s. Each step calls the
model with tools that have no `execute`; tool calls go through a `ToolRunner` that asks the
permission policy, asks an `ApprovalHandler` when the policy says `ask`, and runs the tool. The
run sends each record it adds as a `record` event and returns only how it ended; the host writes
each to a `SessionStore`, an append-only journal, before pulling the next. `createConversation`
wraps this for front ends: one session, turns, steering, an inbox that wakes the model when a
background task ends. Details: `docs/internals/overview.md`.

## Where code lives

- `packages/core` — the agent: `agent/` (loop, conversation, compaction, classifier, cost),
  `providers/`, `tools/`, `permissions/`, `session/`, `config/`. Public API only through
  `src/index.ts`.
- `packages/agents` — ready-made agents composed from core (`createCodingAgent`). A preset
  only composes; logic it needs goes into core first.
- `packages/ui-kit` — formats events, sessions, markdown and diffs as ANSI text. No React.
  Ours, for the CLI and the TUI; not a public API.
- `packages/testing` — scripted models, fake terminal, temp directories.
- `apps/cli` — the `wraith` command; `assemble.ts` builds an agent from config.
- `apps/tui` — the Ink front end behind `wraith chat`, loaded on demand.
- `examples/` — compiled examples of using core. `wraith-skills/using-wraith/SKILL.md` — the skill
  for code built on core.
- `scripts/` — the binary build and the classifier eval.

The user-facing name comes only from `APP_NAME` in `packages/core/src/app.ts` (`.wraith/`,
`~/.wraith/`, `WRAITH_*`). Never hardcode it elsewhere. Packages are published as `@wraith-ai/*`.

## Layer rules

`packages/core/test/layers.test.ts` enforces these:

- `ai`, `@ai-sdk/*` and `@openrouter/*` are imported only in `core/src/agent/` and
  `core/src/providers/`.
- Nothing `core/src/index.ts` loads imports a vendor SDK. Provider constructors are exported
  only from their subpaths, `@wraith-ai/core/providers/*`.
- `process.env` is read only in `core/src/config/load.ts`.
- No `Bun.*` in `packages/*`; they use `node:` APIs so core runs on Node hosts too.
- `node:fs` and `node:child_process` only in `core/src/tools/`, `core/src/config/` and
  `core/src/session/file-store.ts`.
- No React or Ink in `packages/*`.

## Decisions not to reverse by accident

The full list with reasons is `docs/internals/decisions.md`. The ones most often undone:

- A denial goes back to the model as the tool's result; it does not end the run.
- An approval handler returning `undefined` means "no answer" and passes the question on. It is
  not a denial.
- The classifier only narrows which questions reach a human; it can never allow what the policy
  denies. "Don't ask about my edits" is `permissions.workspaceWrites`, not the classifier.
- `loadConfig` takes an explicit project trust decision, with no default. Project files can never
  turn on `yolo` or the classifier.
- API keys: environment first, then `credentials.json`. Deliberate.
- The bill prices `noCacheTokens`; `inputTokens` includes cache reads. Cost is frozen when
  recorded. No price is not zero.
- Nothing that changes goes into the system prompt, and tool declarations are sorted by name, or
  the prompt cache silently stops working.
- Writes never run in parallel. Approval questions are asked one at a time.
- Choosing a model in the UI writes the user's default, never the project's.

## Ways to hurt yourself

Each of these compiles and passes the existing tests:

- **Killing processes by name or command-line pattern.** Stop only PIDs you started. A pattern
  kills other agents' servers and editors.
- **A process test without its own working directory and `WRAITH_HOME`.** It then tests the
  config of whoever runs it.
- **A host that wraps the registry's runner without passing `onDemandTools`.** The model never
  hears of any MCP tool.
- **A classifier returning a bare `"denied"`** instead of `{ decision, decidedBy: "classifier",
  reason }`. The journal records a denial with no reason, authored by a human.
- **A second list of the same fields** (usage, record types, settings). Two lists drift; keep one
  function that owns it.
- **Widening what the capability cache stores without bumping `CAPABILITY_CACHE_VERSION`**, or
  adding a session record type without bumping `SESSION_FORMAT_VERSION`.
- **Calling `loadConfig` or `setConfigValue` directly in `apps/cli`** instead of through
  `host-config.ts`. Host settings silently disappear.
- **A host that applies a `record` event to its session before writing it.** A failed write
  then leaves memory one record ahead of the log, and that record can be the call a written
  result answers: a history every provider rejects on resume.
- **`createCompactor({ model, contextLimit })`** takes the summarising model and the window of the
  run's model, not the summariser's.
- **Changing a rule in the host but not in `examples/` and the using-wraith skill.** Examples compile
  either way and keep teaching the old rule.

## Commands

```bash
bun install                 # install the workspace
bun test                    # everything except live model calls
bun test --coverage         # with coverage (thresholds in bunfig.toml)
bun run typecheck           # tsc --noEmit across packages
bun run wraith <args>       # the CLI from source
bun run build               # binary for this platform → bin/wraith[.exe]
bun run packages            # npm packages → .packages/; scripts/check-packages.ts runs them on Node
```

The build also takes `--targets all` (eight targets), `--no-ripgrep` and `--no-snapshot`; see
`docs/internals/build.md`. After a build `git status` must be clean.

To exercise tools and permissions without a model:

```bash
bun run wraith doctor                                   # environment state; exit 2 if something is missing
bun run wraith tools                                    # what the model sees, what the policy says
bun run wraith tools call grep '{"pattern":"TODO"}'     # one call through the policy
bun run wraith tools call bash '{…}' --explain --session <id>   # the classifier's verdict
```

`bun run eval:classifier` and any `wraith run` against a real provider call a paid model. Do not
run them unless asked.

## Verifying a change

- A change is done when the **full** `bun test` and `bun run typecheck` pass. Not a subset.
- A regression test must fail on the code before the fix. Run it there first.
- Run what you changed: the CLI, `wraith tools call`, the TUI. Many bugs here showed up only when
  the program actually ran.
- Tests outside live evals never touch the network. Use `apps/cli/test/fake-provider.ts` to run
  the real SDK and the real process against a local server.
- Assert who decided (`decidedBy`, a record's state), not only the outcome.
- When something has no visible failure (speed, flicker, cache hits), measure before you fix.
- Before writing from scratch something other agents take from a library, check what opencode,
  pi, Codex and gemini-cli use. Their bug trackers often already hold the failure you are about
  to design.
- Before adding complexity for a rare edge case, state the failure, how likely it is and what it
  costs. Ask rather than silently widening the change.

`docs/internals/testing.md` has the test levels and the rules behind them.

## Conventions

- ESM, `import type` for types, no `export default` except React components.
- Files in `kebab-case.ts`, React components in `PascalCase.tsx`.
- Tests live in `<package>/test/`, mirroring `src/`, never next to the code.
- Errors are `AgentError` with a stable `code`; UIs recognise errors by code.
- No deep imports into another package; use its `index.ts`.
- Comments explain why, never what, in a line or two (a test caps their length). They never point
  at documents outside the repository.
- Keys and secrets never appear in logs, events or error messages.
- No new dependency without a reason; prefer the standard library (`util.parseArgs`, not a CLI
  framework).
- Everything in the repository is in English: code, comments, UI text, errors, prompts, tool
  descriptions, docs, commits.
- Edit files with file-editing tools, not shell redirection or `sed`.

## Commits, issues and docs

- Never commit unless asked. Stage the files you changed, by path.
- Commit title: one plain sentence saying what changed. Body: why, and what a reviewer would not
  guess. No `feat:`/`fix:` prefixes.
- A feature doesn't need an issue; the commit is the record. Issues are for bugs not fixed in the
  same change, reports from users, and work someone else can pick up. A commit that fixes one says
  `Fixes #123`.
- Don't commit plans, research notes or scratch files.
- `docs/internals/` holds decisions, constraints that span packages, and traps the code cannot
  show. Before adding a paragraph, ask what a maintainer would get wrong without it; if the code
  answers that, leave it out. A reason that belongs to one spot in the code is a short comment
  there.
- When a decision changes, rewrite the text. Don't append a second version.

## Internals

Read the page for the area before changing it:

| Area | Page |
| --- | --- |
| packages, layers, the loop, events | `docs/internals/overview.md` |
| the list of decisions | `docs/internals/decisions.md` |
| permissions, approvals, the classifier | `docs/internals/approvals.md` |
| session journal, resume, compaction | `docs/internals/sessions.md` |
| config layers, project trust, API keys | `docs/internals/configuration.md` |
| providers, model catalog, prompt cache, cost | `docs/internals/providers.md` |
| tools, parallel calls, paths, web, MCP | `docs/internals/tools.md` |
| inbox, conversation, background tasks | `docs/internals/conversation.md` |
| ui-kit and the CLI | `docs/internals/cli.md` |
| the TUI | `docs/internals/tui.md` |
| the binary and CI | `docs/internals/build.md` |
| tests | `docs/internals/testing.md` |
