# ui-kit and the CLI

## `@wraith-ai/ui-kit`

It renders two things: **the stream** (`formatEvent`, what is happening now) and **the journal**
(`formatMessage`, `formatRecord`, what already happened). Both return lines, not one block of
text, so Ink can render one `<Text>` per line.

- **A transcript shows what the stream showed.** A resumed conversation once came back as raw
  markdown with role headers and reasoning that the live turn never printed: the replay path
  had no renderer. Replay goes by records, not by messages, and shares the stream's renderers.
  Two paths to the same screen that agree only by accident will stop agreeing.
- `Rendered` has two channels, `inline` (no line ending) and `lines`. `text-delta` arrives in
  fragments without line boundaries; a formatter returning only lines would force every
  consumer to buffer on its own.
- **A tool call is drawn as `name(argument)`.** `ui-kit` adds the name, parentheses, colour and
  width; the argument and the result line come from the tool's `describe` and `describeResult`,
  which the host passes in (`describeTools()`). The same path serves `run`, the chat,
  `--continue` and `sessions show`. A result arriving early is held so results stay under their
  calls in call order (`createToolStream`).
- A description field on the `tool-call` event was considered and rejected: the event contract
  only grows, `--json` would carry a sentence for humans instead of exact arguments, and replay
  from the journal needs the same seam anyway. **What reverses this:** a consumer that receives
  events but has no access to the tools — a browser behind a server. Then a `title` field in
  the event data (as opencode does) is the move; adding a field breaks nobody.
- **Diffs go to the screen only.** A diff needs the file before the change, which must never
  reach the model's context. Tools compute a `preview` for the approval card, and report what a
  write did through `showChange`; it is journalled as a `change` record the model never sees.
- **Markdown renders by blocks**: closed blocks plus one block in progress. Re-parsing the whole
  buffer on every delta is quadratic and flickers. The block in progress is shown **up to its
  last newline** — paragraphs whole, lists by item, code by line — because half a line can
  change meaning when the rest arrives.
- **Tables are fitted to the width when drawn**, not when parsed: a table's shape is a column
  allocation that depends on the width, so the TUI keeps tables as data and re-fits on resize.
  Columns get at least their longest word, at most 20, the rest proportionally; when words do
  not fit, rows become records.
- Prose uses the 16-colour theme; the host detects colour depth (`ui-kit` reads no environment)
  and passes it to `themeFor`.

## The CLI

`apps/cli/src/main.ts` dispatches with `util.parseArgs` — no CLI framework. `runCli(argv, io)`
returns an exit code; `process.exit` is called in one place. Exit codes: `0` ok, `1` agent error,
`2` usage or configuration error, `130` interrupted.

- **Only a failure the caller should act on fails the exit.** Leaving the chat with Ctrl+C is the
  usual way out, so it exits `0` like `/exit`; `130` belongs to `run`, where a script needs to
  tell a stopped run from a finished one. `mcp list` exits `0` with a server down or not signed
  in: the list is the answer, and a non-zero code read as the CLI itself breaking.

- **stdout is content, stderr is metadata.** `wraith run "…" > report.md` gives a clean file;
  the session id and notes go to stderr. With `--json`, every `AgentEvent` is one NDJSON line.
- `wraith chat` loads the TUI with a dynamic import; `run` never loads React.
- Commands are named for what they do: `key set|list|rm` stores a key the user already has
  (nothing is authenticated), `login`/`logout` is a real sign-in. Neither name lies when both
  exist.

### The system prompt belongs to the application

The product prompt lives in `apps/cli/src/prompts/system.md`, imported as an asset so it is
inside the binary. **Core has no default prompt.** The few sentences the loop's behaviour depends
on (do not retry a refused call) are exported by core as a constant (`agent/prompts.ts`) and the
CLI composes its prompt from them.

The host appends an **environment block**: OS, shell, working directory, whether this is a git
repository and its branch, a listing of the root, the scratchpad path. An agent without these
facts spends its first turns on reconnaissance, and every turn is a full model call. The block
is frozen with the session (see the prompt cache in [providers](./providers.md)).

**The block itself is core's** (`environmentBlock` in `config/environment.ts`), because every
host on core needs the same facts and half of them describe core's own tools. It sits in
`config/`, not beside the prompt fragments in `agent/`, because it reads the disk. The CLI adds
only the lines naming the session's directories, whose layout is the host's.

### Sessions in `run`

A new session by default; continuing is explicit (`--continue`, `--session <id>`). `--continue`
picks the latest session of the same mode (`meta.source`) in the same checkout; with nothing to
continue it starts a new one and says so. The session id must be discoverable from the first
run: stderr in text mode, the event stream in `--json`.

### Agents in `run`

`run` answers one prompt and leaves, so its conversation does not wake itself. Agents are the
exception: while one the model started is at work the command stays, waits on the task registry,
and starts a run for each report. Without this a model that did not call `task_wait` would lose
its agents at the end of its turn. A run with no agent at work ends with its turn as before, and
what is left in the background is stopped.

In `--json` the agents' events are in the same stream, each with the asking run as
`parentRunId` and the agent's id as `run-start.sessionId`. **Their `record` events are left
out**: they belong to the agents' own sessions, and a script that stores every `record` would
store them in the wrong log. In text mode only the start and the report are shown.

The session's agents are made in `sessionRuntime`, beside its inbox and tasks, not in a build:
an agent at work outlives a change of model, as a task does. A build tells them which model it
runs on, which is what agents started from then on use by default.

### Approvals when nobody is at the terminal

With stdin not a TTY no approval handler is installed, so `ask` becomes the existing refusal
"nobody was asked". `--yolo` and `--auto` are the only ways a call that needs approval passes in
a pipe. With `--auto` the chain has one link; classifier silence becomes the same `unattended`
refusal, so a dead classifier provider stops one call, not the session, and the journal says why.

`--yolo` drops the rules, including a `deny` by domain; `permissions.mode: "yolo"` in a file is
blocked for projects (see [configuration](./configuration.md)).

### `wraith rpc`

One conversation held for another program: commands come in on stdin as JSON lines (`prompt`,
`steer`, `approval`, `abort`), and stdout carries a `ready` line with the session id, then every
event as `run --json` writes it, with one `response` for each command.

- **A `response` says whether the command was taken, not how the turn went.** It is written
  before the turn runs, so a bad image or an unknown `approvalId` is answered at once and with
  the command's `id`. A turn that fails later reaches the client as `turn-error`.
- **stdin is the protocol, so nothing may read from it.** The project trust question is not
  asked; an untrusted project runs without its settings and says so on stderr, as a pipe does.
- **Closing stdin means the client is gone.** The turn is cancelled and the journal closed, and
  every open question, and any asked after that, ends as `unattended`: nobody answered it, and
  the journal must not say a user did.
- **`abort` refuses the open questions of the conversation in the user's name.** Not the
  agents': an agent at work is not part of the turn, and it keeps waiting for its answer.
- Sessions are marked `rpc`, so `run --continue` never picks up an editor's conversation.

### Interrupting

In `run`, SIGINT aborts the run, the loop finishes as `aborted`, **the journal is closed**, and the
process exits with `130`. A second Ctrl+C kills hard. Inside the TUI, Esc (and a first Ctrl+C
during a turn) cancels the turn, not the application; a second Ctrl+C leaves with `0`.

### `wraith doctor`

The binary starts even when half the agent cannot work: no bash, no key, a ripgrep that failed
to unpack. Without a check the user learns it from the model's behaviour. `doctor` prints the
**state**, not the settings (`config show` says what `tools.bashPath` contains; `doctor` says what
was found), never prints keys (only where each came from), warns about a provider key in a
workspace `.env`, and exits `2` when something is missing so CI and install scripts can use it.
Its `version` row tests itself: a binary that says `0.0.0-dev` means the version `--define` did
nothing.
