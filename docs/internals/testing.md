# Testing

Tests live in `<package>/test/`, mirroring `src/`, never next to the code. `src/` holds only
production code, which keeps the layer guard (it scans `src/`) exact.

| Level | What | Where |
| --- | --- | --- |
| L0 architecture | layer rules, comment rules | `core/test/layers.test.ts`, `core/test/comments.test.ts` |
| L1 unit | config, registry, policy, formatters, path checks, `messages.ts` | `<package>/test/**` |
| L2 loop | event sequences from a scripted model | `core/test/agent/` |
| L3 tools | real filesystem in a temp directory, `bash` on harmless commands, no SDK | `core/test/tools/` |
| L4 store contract | one suite run over every `SessionBackend`, alone and under the store, plus migrations | `core/test/session/*.contract.test.ts` |
| L5 front end | the real Ink tree on fake terminal streams | `apps/tui/test/`, `apps/cli/test/chat.e2e.test.ts` |
| L5 CLI end to end | the real process, then the compiled binary, against a fake provider | `apps/cli/test/*.e2e.test.ts` |
| L6 live | real model calls, run by hand, cost money | `bun run eval:classifier` |

`bun test` runs everything except live calls. **No test outside L6 touches the network**: a
checkout without an API key must give a green run. A step is done when the **full** `bun test`
and `bun run typecheck` are green — not a subset; a fix that passed its own module's tests once
broke session resume, and the end-to-end test for it existed but was not run.

## Tools

- `@wraith-ai/testing`: `scriptedModel([...])` plays steps (text, also as an array of deltas, or
  tool calls); `collect` gathers events; temp directories; `fakeTerminal` and `screenOf` for
  the TUI.
- Loop tests assert the **sequence of event types** plus chosen fields, not whole objects.
- **Tool tests do not mock the disk.** A temp directory is cheaper than a mock and catches what a
  mock agrees with: path separators, missing parent directories, encodings.
- A test that needs an external binary is split: the parser runs on captured output everywhere;
  the end-to-end run only where the binary is installed.
- **`apps/cli/test/fake-provider.ts`** is a local HTTP server speaking the OpenAI wire format, so
  the real SDK, the real loop and the real CLI process run against it, and the request body can
  be inspected. A model stub proves less: the request body, the stream format, the provider
  factory and the journal on disk are out of its reach, and those are where such commands break.
  It answers both streaming and non-streaming calls (the classifier uses `generateText`).
- **Web tools go through `core/test/tools/web/fake-web.ts`**: a real local server plus a `fetch`
  and `lookup` that route every host to it, because `web_fetch` refuses `localhost` and the
  address guard is what the test must pass through, not around.
- Background tasks are tested without clocks and without processes where possible: a slow fake
  tool whose promise the test controls; a real process only for `bash`.

## Rules that came from tests passing for the wrong reason

- **Run a regression test on the old code first, and watch it fail.** Several fixes here had
  tests that passed without the fix: a script with `#!/bin/bash` instead of `#!/usr/bin/env bash`,
  a child process instead of a detached grandchild, a geometry test that agreed with the old
  layout.
- **Assert who decided, not only the outcome.** A file that was not written might be a
  classifier's denial or a classifier that crashed and fell back to "nobody was asked". Assert
  `decidedBy` and `reason`, the task record's state and `by`.
- **A process test gets its own working directory and its own `WRAITH_HOME`.** Otherwise it
  asserts against whatever config the person running it has. Do not replace `USERPROFILE` on
  Windows: temp lives under the real home directory and the upward search finds the developer's
  `~/.wraith`.
- **Set the disk up the way it really looks.** Path tests that each passed their own
  `hasProjectDir` never covered a home directory containing `.wraith`, or a fresh clone without
  `.wraith/`, and both were real bugs.
- **A schema test proves a setting is saved, not that anything reads it.** A config key existed
  for several releases with no production reader; only a test of the mechanism with two
  different values catches that.
- **A field in an event is not a field in the journal.** A regression for something that must
  survive a restart goes the whole way: run it, then read the session back in another process.
- **Something that fails silently needs a straddling test**: the prompt cache, waking the model,
  a host stamp. Inspect the request body through the fake provider.
- **Two lists of the same fields will diverge.** When a test needs a list of fields, the code
  should have one function that owns it.
- A stub that ignores its argument passes whatever was passed. A describer stub should read a
  field, so unwrapping is actually tested.

## Measuring

When behaviour has no visible failure — speed, flicker, a cache that is not hit — measure before
writing a fix. Several plausible hypotheses here were wrong and the measurement took one script.
Try the change by running it (`bun run wraith …`, `wraith tools call`), not only through tests:
many real bugs showed up only when the CLI or the binary was actually started.
