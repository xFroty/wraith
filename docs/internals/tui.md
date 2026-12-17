# The TUI

`apps/tui` is an Ink front end. It declares what it needs as `TuiDeps` and `TuiBuild`
(`deps.ts`); `apps/cli` satisfies them structurally (`chat.ts`, `assemble.ts`), so the TUI never
imports the CLI.

## State lives outside React

Session, agent, transcript, approval mode and queues live in a plain store (`state.ts`) read
with `useSyncExternalStore`; `controller.ts` runs turns, approvals and commands. Because nothing
important lives in the tree, the frame can be unmounted and mounted again in place — switching
frames, writing the conversation to the native scrollback, handing the terminal to `$EDITOR` —
through one branch, `TuiState.suspend`, in the `startTui` loop. A second mechanism that tears
Ink down and up would be a second place to break.

- `buildAgent` takes the **session**, because `/new` changes the cache key; `/model` rebuilds the
  agent without restarting the process.
- **The approval mode is state read when a question is asked**, not a build argument, so
  `Shift+Tab` works while the agent is working. The cycle is `ask ↔ auto`; `yolo` is reachable
  only when the session was started with `--yolo`.
- The status bar does not sum usage itself: run usage resets per run, so costs come from the
  store's session summaries.
- **The activity line's clock is the front end's; the turn's length is the core's.** The line
  ticks from `activity.since`, kept in the store so `/tui` does not restart it, and costs one
  full repaint a second during a turn. The line that closes a turn shows the `durationMs` the
  run recorded, live and after a resume alike. The line and a blank row on either side exist
  over the composer only during a turn, so `hit.ts` counts all three when it places the menu.
- Every list over the composer opens through `openList(spec)` in the controller; `App.tsx` and
  `OverlayPanel.tsx` know no list by name. A new panel is one call, not a branch in three files.
- The approval card waits until the keyboard has been quiet for a second, so a keystroke meant
  for the composer does not answer it. `Shift+Tab` does not move the meaning of its cursor.
- Esc cancels the turn **and** refuses the open card. Refusing the card alone hangs the turn:
  the model asks for the same tool again, a new card opens, forever.
- **"For the rest of this turn" is granted to the run that asked**, kept by session and run id,
  not as one switch reset when a turn starts. An agent in the background asks from a run of its
  own, also while no turn is running, and one switch set then covered every later call of every
  agent until the next turn. The card names the agent when the question is not the session's
  own agent's: it can open while the person reads something unrelated.
- **An agent's conversation is drawn into `agentView`, never into `transcript`.** `Enter` on
  its row in `/tasks` opens it in the full-screen frame; the session's turn goes on writing its
  own transcript underneath. Whatever draws, selects or searches reads `onScreen(state)`, or it
  shows the session while an agent is on screen. The view reads the agent's log, then follows
  `subagents.subscribe`: a record is announced after it is written, so one announced during
  the read sends the view back to read again. A step under way when the view opens streamed
  part of its text already, so it is not drawn live: the view draws the log again when the
  next step starts or the turn ends. Dropping that step's records instead loses an agent's
  answer whenever the view opens while the agent writes it.

## Two frames

`tui.mode` is `fullscreen` by default; `classic` (Ink's `<Static>` plus a live tail, writing to
the terminal's own scrollback) is the fallback and must keep working on its own. One set of
components, two frames, switched in place (`/tui`). A failed full-screen start is counted per
version and falls back to classic, with a row in `doctor` — a renderer failing silently on
someone else's terminal is exactly the failure this project keeps designing against.

The transcript is a flat array of **logical lines**; wrapping is a function of painting
(`viewport.ts`, an incremental `WrapCache`), so resize has something to recompute and
virtualisation is a slice counted from the bottom (following the tail is free).

Terminal facts these choices stand on, each measured:

- **The full-screen frame is one row shorter than the terminal, and must stay so.** At full
  height Ink treats the frame as full-screen and, on Windows, repaints with `ESC[2J` — clearing
  the screen on every keystroke and wheel tick (`FRAME_MARGIN`).
- **`incrementalRendering: false`.** Writing only changed cells is exactly what ConPTY gets
  wrong: it leaves fragments of earlier frames until a resize. Synchronized output (DEC 2026)
  does not fix it; we bracket every frame and the fragments stayed. `Ctrl+L` repaints.
- **`maxFps: 120`.** The frame cap never creates frames; it decides whether two close events get
  two frames. Ink's default 30 drops key auto-repeat (about 30/s), 60 drops the mouse wheel
  (about 85 reports/s). The terminal itself takes hundreds of full repaints per second.
- **A patch that changes nothing does not notify** (`state.ts`): held Backspace in an empty field
  and wheel ticks at the bottom were full renders for nothing.
- `useBoxMetrics` sets state from an effect, so every keystroke is two React passes; the visible
  slice is under `useMemo` and the message list under `memo`.
- React already batches all synchronous writes from one stdin read into one render; a wheel
  throttle would repeat that one level up. It comes back only with a terminal that sends several
  reports per notch, and a measurement.

The classic frame has no transcript reader: there the transcript **is** the scrollback.

## Keyboard

- **Ink 7 reads keys through `readable` + `stdin.read()`**, not the `data` event.
- Windows console input arrives in VT mode: `Ctrl+Backspace` is `7f`/`08` as in xterm (not what
  the Win32 docs suggest), `Shift+Enter` is the same byte as `Enter` (`0d`) and works only under
  the kitty keyboard protocol, `Ctrl+Enter` and `Ctrl+J` are `0a`. Line breaks in the composer:
  `Shift+Enter`, `Ctrl+Enter`, `Ctrl+J`, `Alt+Enter`, and `\` + `Enter`. `kittyKeyboard: "auto"`.
- **A lone `Esc` followed within a few milliseconds by a key is `Alt+key`** to a terminal.
- Many characters in one read is a paste. Pasted text from Windows Terminal carries `\r`, which
  the composer strips (`cleanInput`) or it draws a carriage return over the frame.
- A paste goes where a typed character would go (`keyboardOwner()`), not always to the composer.
- **A terminal pastes text only.** An image is read from the system clipboard on `Alt+V` or
  `Ctrl+V` (Windows Terminal keeps `Ctrl+V` for its own paste, so there only `Alt+V` reaches
  us); a dragged file arrives as its path and is attached when it names an image. The draft
  holds `[Image #N]`, never a name or a path. On send, only images whose marker is still there
  go, numbered again (`takePrompt`); a cancel joins the prompts it hands back with their markers
  moved past each other's (`joinPrompts`).
- Everything must be reachable from the keyboard: `PgUp`/`PgDn`/`Ctrl+Home`/`Ctrl+End` scroll,
  `Ctrl+O` opens the transcript reader (search, `[` writes the conversation to the scrollback,
  `e` opens it in `$EDITOR`).
- Whether an editor needs the terminal is a separate question from which editor it is, and must
  be asked before unmounting. The host guesses from the program name (`EditorHandle.needsTerminal`
  in `apps/cli/src/editor.ts`); an unknown name suspends, because a terminal editor without the
  screen is unusable while a window editor with it only flickers. `tui.suspendOnEdit` overrides.

## Mouse, selection and the clipboard

- Mouse modes 1000 + 1002 + 1006 (SGR), no hover. Left on, a terminal in the alternate screen
  scrolls the **primary** buffer — the shell that launched us. Off switch from day one:
  `tui.mouse`, `WRAITH_DISABLE_MOUSE=1`. `tui.scrollSpeed` because the terminal does not say
  how many lines a notch means.
- **We implement selection ourselves.** The terminal's own selection (with `Shift`) selects
  screen cells, so a copy picks up chrome and breaks paragraphs at the wrap. A selection point
  is a text position `{ line, offset }`, not a cell; wrapped rows carry their origin. Chrome,
  timestamps and bullets are not text and never get copied.
- Click positions come from a **computed** layout (`hit.ts`). A geometry test agrees with any
  layout it was written for; the regression for a dead click lives in a test through the real
  frame. Clicks on the approval card were left out: its header wraps, so its rows cannot be
  computed from the frame's layout.
- The clipboard belongs to the host (`apps/cli/src/clipboard.ts`): one write per copy (two writes
  made Windows Terminal ask twice), OSC 52 encodes UTF-8 bytes, tmux goes through
  `tmux load-buffer -w -`. `tui.copyOnSelect` copies on release.
- Reading an image is the host's too: PowerShell with `-STA` (the clipboard answers only a
  single-threaded apartment) on Windows and WSL, `osascript` on macOS, `wl-paste` or `xclip`
  elsewhere. A missing tool is named, never taken for an empty clipboard; over ssh the
  clipboard is on another machine, and the paste says so.

## Testing the TUI

- `fakeTerminal` in `@wraith-ai/testing` gives the real Ink tree streams that behave like a
  terminal. **A stream stand-in must be a real stream** (`PassThrough` with `isTTY` and
  `setRawMode`): a hand-written emitter rendered fine and answered no key.
- `press()` sends keys with a gap; keys without one merge into one read, which the app treats as
  a paste, so a test "of typing" passes through the paste path.
- Wait for what should happen instead of sleeping. Keys sent while the tree is unmounted arrive
  as one chunk after it returns, and two `Ctrl+C` in one chunk count as one.
- `screenOf` replays escape sequences onto a grid and answers "what is on the screen **now**".
  The plain text of everything ever written cannot tell a correct frame from one that leaves a
  stale row behind; `apps/tui/test/screen.test.tsx` checks there is exactly one status bar.
- A test timeout carries the last frame, so a failure shows the screen instead of "did not
  happen".
