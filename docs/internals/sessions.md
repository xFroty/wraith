# Sessions and compaction

## A session is a journal

On disk a session is an append-only list of records (`session/format.ts`); the `Session` in
memory is a **projection** of it (`project()`). Real coding sessions reach several
megabytes, and rewriting the file after every turn costs more the longer the conversation
gets; appending costs the same every time. A torn write loses one line, not the history.

That is why `SessionStore` has no `save(session)`: two write paths that must agree to the
last field always drift apart. The port is `create`, `get` (the projection), `records` (the
raw journal), `append`, `list` and `delete`.

Record types: `header`, `message`, `usage`, `compaction`, `approval`, `title`, `meta`,
`system`, `change`, `finish`, `task`, `checkpoint`. A few that are easy to misread:

- **`approval`** records who let each call through, why, and what the decision cost. Without
  it a verdict exists only as a live event and is gone with the process — and in a run with
  nobody watching it is the one thing worth auditing. Its `usage` is attribution; the tokens
  are also written as an ordinary `usage` record, and only `usage` records move the totals.
- **`change`** is what a write did to a file, cut to the changed region, **for the screen
  only**. `project()` ignores it, so it never reaches the model.
- **`system`** is the system prompt that actually went to the model, written only when it
  changes and reused on resume, so a resumed session keeps its prompt cache.
- **`task`** is the first record besides `message` that produces a model message (a
  background task's end). Everything that counts messages asks one function, `messageOf`.
  An ending may carry `usage`, what the task spent on models of its own. Like an approval's it
  is attribution: whoever writes the record owes a `usage` record beside it (`usageOwed`), which
  the loop pays on delivery and a conversation pays for what is left at `close()`.
- **`checkpoint`** closes every append and carries running totals, the model, the provider
  and the title. `list()` reads the header (first line) and the last checkpoint (the tail of
  the file) instead of parsing megabytes, and a torn last line is dropped while the state
  before it stays valid.

### The store and what keeps its records

`createSessionStore(backend)` is the one implementation of the port. It owns everything that
needs to understand a record: the header, `seq`, the time of an undated record, running
totals, the closing checkpoint, migrations, the projection and the listing row. A
`SessionBackend` under it keeps records in the order given and hands them back unchanged:
`create`, `append`, `read`, `ends` (the first and last record), `list` (the ends of every
session) and `delete`. It never reads what a record says, so a file, memory and a database
differ only there.

- **`seq` is the store's claim about where a record goes**, taken from the last record the
  backend holds. Nothing in core reads it back. A backend may refuse a number it already has
  (a unique index on session and `seq`), which is how a database detects a second writer; the
  file backend compares sizes instead, see "Who writes".
- **Appends to one session run one after another** inside the store. Two at once would read
  the same cursor and take the same `seq`.
- **A session whose header names a `parent`** (an agent's) is left out of `list()`, and
  `delete` removes it before its parent, so a failure leaves the parent to delete again. Both
  read every header; the backend keeps such a session like any other, and one that cuts
  `list(limit)` short is asked again without the limit when agents' sessions filled it.
- **A write the backend refuses drops the cursor.** The next append asks for the ends again,
  and when the last record is not a checkpoint — another writer's, or an append cut off
  before its own — the totals are replayed from the log instead of read from a stale one.
- The backend contract is `sessionBackendContract` in `@wraith-ai/testing`: a list of checks
  with no test runner in them, so an adapter outside this repository runs the same ones
  (`core/test/session/backend.contract.test.ts` does, for file and memory). The store itself
  is checked over both in `core/test/session/store.contract.test.ts`.

### Versions

`Session.messages` uses the AI SDK's message type — a deliberate leak, cheaper than a format
of our own — so a new SDK major could invalidate saved sessions. The header carries
`formatVersion` and `sdkMajor`. Reading an older format runs its migrations; reading a newer
one fails with `session/unsupported-version`. A different `sdkMajor` is a logged warning, not
a refusal: history usually survives an SDK major.

**Bump `SESSION_FORMAT_VERSION` for every new record type**, even when the migration is the
identity. The bump buys an older build opening a newer journal "update wraith" instead of
"unknown record type", which reads as a corrupt file that is not corrupt.

### Who writes

Not the loop. Every record it makes leaves as a `record` event before its next event, and the
host writes it before pulling that event, so the run waits on the write:

```ts
for await (const event of run(agent, { session, prompt })) {
  if (event.type !== "record") continue;
  await store.append(session.id, [event.record]);
  session = applyRecords(session, [event.record]);
}
```

The loop does not know whether history lives on disk, in Postgres or nowhere. A process that
dies mid-turn loses what one event held, not the turn with the calls that already changed
files. The records are the only copy of what the run added; `RunResult` says how it ended and
repeats none of them, since a second copy is one a host can write twice.

- **A record enters memory only once it is written.** Applied first, a failed write leaves the
  session one record ahead of the log, and that record can be the call a written result
  answers. `createConversation` ends the run when a write fails.
- **A history that ends on calls without results** — the process died between a step and its
  tools — gets them answered by the next run, before anything new, with a result saying the
  call may or may not have happened. Codex answers such calls "aborted", pi "No result
  provided".
- **A checkpoint closes every append**, so writing one record at a time made journals about 10%
  larger than writing a run at once (measured on 91 real sessions; one append is about 0.35 ms).
  Batching would buffer records in the host, which is the loss this change removes.
- A test resumes a run from its records and checks that the model is sent what the last request
  sent, then the last answer: the prefix a resumed session's cache depends on.

`createConversation` does this for you and chains its writes, so records enter its session
in the order they were written.

A second process appending to the same journal is detected, not locked, and only partly: the
file backend remembers the file size after its last write and compares it before the next, so a process that
has already written to the session (an open chat) gets `session/concurrent-write` instead of
interleaving two conversations. A process that appends once (`wraith run --session`) has
nothing to compare against; its turn lands after the other one, built on a history that did
not include it. Failing there would throw away a turn already paid for; a real lock taken when
the session is opened is a separate project.

### The file appears with the first message

`createFileSessionStore` returns a session from `create()` at once but writes nothing until
the first `message` record; records appended before that (a title, `meta`) wait in memory.
Opening the chat and leaving without a word would otherwise leave an empty journal, and
`--continue` would resume it instead of the last real conversation. **This is an option of
the store, `deferUntilFirstMessage`, not a rule of the port**: knowing what a message is
takes reading a record, so it cannot live in a backend. The file store turns it on. A server
that creates a session in one request and gets its first message in another leaves it off
and the session is kept from `create()`. The contract only says that after the first message
is written the session is listed and readable from a new store instance.

### What the journal remembers

- **When each thing happened.** The loop dates every record as it makes it, with the agent's
  clock, and the store dates only records that arrive undated; a backend never dates
  anything. A prompt stamped at write time showed, after a resume, the minute its turn ended,
  when turns were written whole. The `checkpoint` keeps the write time: `updatedAt` and the
  order of `list()` mean "last written". A run's length is the `finish` record's `durationMs`, not a difference of
  two `ts`: a journal does not say where a run began.
- **The model of every turn.** The loop appends a `meta` record with model, provider and
  profile at the start of a run, only when it differs from what the session already has. A
  session may be resumed with another model; without this nobody can tell who wrote which
  turn, and that is exactly where cache counters drop to zero.
- **Where the session came from.** The header's `meta.source` (`run` or `chat`) never
  changes; `--continue` filters on it. `meta.checkout` is the checkout the session was
  created in; `inCheckout(summary, paths)` in `config/paths.ts` decides whether a session
  belongs to the current one. The rule lives in core, next to the definition of a checkout,
  so a second host does not rewrite it with one detail missing.
- **The title.** By default the start of the first user message — and only of that message,
  because after compaction the summary returns as a user message and would rename the
  session halfway. A helper model writes a better title after the first turn
  (`session.autoTitle`). Precedence `message` < `model` < `user`: once written a title is not
  rewritten, and a title the user set wins for good. The helper's cost goes through a
  `usage` record like every other call.
- **Images, in the message they came in.** A pasted image is a `file` part of the prompt, a
  tool's is one of its result, base64 inside the line, whatever the vendor. No side files, so
  the journal alone resumes and exports. A vendor's own form is made per request and never
  written ([providers](./providers.md#images)). A prompt without images is the plain string
  it always was, so no format version changed.

`SessionSummary` is built by one function, `summaryFrom`, whatever the backend. Two paths to
the same summary agreed while it had four fields and drifted when it grew.

Sessions live in `~/.wraith/projects/<slug>/sessions/<id>.jsonl`. The slug is the path of
the repository's main checkout, so running from a subdirectory or a worktree shows the same
history. How the repository is found: [configuration](./configuration.md).

## Compaction

A **model** compacts, not a heuristic: a summary keeps the goal and the decisions taken,
while dropping the oldest messages loses exactly what tells the agent what it is doing.

- **`CompactionResult` carries no messages.** It is a decision; history is rebuilt by
  `applyCompaction`, the same function `project()` uses when reading a journal. A compactor
  returning its own message array could produce a history that reloading would not
  reproduce.
- **The threshold** is `contextLimit − reserveOutputTokens − bufferTokens`, computed by
  `contextUsage()`, which the context meter in the UI uses too. Two thresholds computed in
  two places disagree at the moment someone looks at the meter. The count is the previous
  step's `inputTokens` from the provider; before the first step, characters divided by four.
- **The window comes from the run's model, with each history** (`CompactionInput.model`), not
  from `createCompactor`. The decision is when the conversation stops fitting, so it is the
  run's window; given at construction it was easy to pass the summariser's. A compactor on an
  agent with no known window is never asked: the loop says so once a run, with
  `compaction-failed` (`compaction/unknown-window`), and the run goes on uncompacted. A host
  that asks anyway gets that error thrown.
- **A summariser too small for the transcript is not asked.** The run's model writes that
  summary: its window held the whole history, and one such call costs about one step. The
  result's `fellBack` says why, the `compaction` event carries it, and the usage is priced at
  the run's model. Its own window unknown, the summariser is tried. A summary in parts, each
  without the rest, was rejected: it contradicts itself.
- **The summary has no length of ours.** Its cap is the summarising model's output limit or
  the room its window has left after the transcript, whichever is less; with neither known,
  the provider's. A fixed 4096 cut long sessions' summaries short. `compaction.summaryMaxTokens`
  is an optional cap for whoever wants one.
- **A summary cut off at the cap is refused** (`compaction/truncated`): it would replace the
  history with its beginning and lose the end, where the latest work is. The history stays
  as it is, and the call is still billed: the error carries its usage, which
  `compactionSpend(error)` returns for the loop and for a host's `/compact`.
- **Events:** `compaction-start` only when the model is really called (summarising takes tens
  of seconds; without a signal people press Esc). Every start has exactly one end:
  `compaction` or `compaction-failed`.
- **Failure does not end the turn.** Esc ends it as `aborted` with its records; any other
  error emits `compaction-failed` and the step continues uncompacted. Losing the prompt and
  the tool calls that already changed files is worse than an oversized request.
- **`compactNow`** is an optional second entry for `/compact [note]`: it skips the threshold,
  never the tail. A required method would force every compactor to stub it; a missing one is
  visible to the host. The note goes into the prompt before the transcript, never into the
  template.

Invariants:

1. A `tool-call` / `tool-result` pair is never split. An orphaned result is a 400 from the
   provider, not a worse answer.
2. The last `keepLastTurns` turns stay verbatim, within a budget of a quarter of the
   threshold. A turn larger than that is cut inside, at a message boundary that respects
   rule 1; otherwise the compactor would re-summarise its own summary on every step.
3. The summary enters as one user message at the start of the new history, labelled so the
   model knows it is a summary, not an instruction.
4. The summarising call's tokens go into the session's usage. Otherwise the bill lies.

The summary follows `COMPACTION_TEMPLATE` in `agent/compact.ts`: goal, constraints (including
anything the user rejected — the approval classifier reads history after compaction), progress,
decisions, next steps, critical context. By default the run's own model summarises;
`compaction.model` names a cheaper profile.
