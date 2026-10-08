import {
  APP_NAME,
  addUsage,
  applyCompaction,
  applyRecords,
  builtinOAuthMethods,
  isAgentError,
  run,
  type ApprovalHandler,
  type ApprovalResolution,
  type FileChange,
  type ModelMessage,
  type ReasoningEffort,
  type Session,
  type SessionRecord,
  type Usage,
} from "@wraith-ai/core";
import {
  createProseStream,
  createToolStream,
  formatChange,
  formatCompaction,
  formatCost,
  formatError,
  formatEvent,
  formatFinish,
  formatMessage,
  type FormatOptions,
  type MarkdownLine,
  messageBody,
  pairToolResults,
  stripAnsi,
  timestamp,
  type Theme,
  type Verdict,
} from "@wraith-ai/ui-kit";
import { approvalRows } from "./approval";
import { COMMANDS, helpLines, parseCommand } from "./commands";
import { applyCompletion, completionAt, fuzzyRank } from "./completion";
import type {
  ModelOption,
  ProviderStatus,
  SettingChange,
  SignInHandle,
  TuiBuild,
  TuiDeps,
} from "./deps";
import { glyphsFor } from "./glyphs";
import { standingGrant, type StandingGrant } from "./grant";
import { contextMeter, contextPercent } from "./meter";
import { effortLevels, effortRows, isEffortLevel, modelRows, PICKER_KEYS } from "./model-choices";
import { findMatches, stepMatch } from "./search";
import { moveSelection, selectedRow, type SelectRow } from "./select";
import { selectedText, selectionRange } from "./selection";
import {
  labelFor,
  settingAt,
  settingsIn,
  type SettingSection,
} from "./settings-catalog";
import { transcriptText } from "./transcript";
import {
  createTuiStore,
  FRAME_MODES,
  nextApprovalMode,
  spaced,
  tag,
  type ApprovalMode,
  type FrameMode,
  type OpenApproval,
  type TranscriptLine,
  type TranscriptRole,
  type TuiState,
  type TuiStore,
  type Viewer,
} from "./state";

/**
 * The conversation, as one object that owns everything React must not.
 *
 * `run()` is one prompt in and one `RunResult` out; a chat is many of those on
 * one session in one process, and the five rules that keeps honest are in
 * §8.3.1. They are all here, in one turn loop, because a second front end
 * getting one of them wrong is silent: the history looks right, the bill looks
 * right, and the session behaves differently after a restart.
 */

export interface ControllerOptions {
  theme: Theme;
}

/** Quiet in the composer before a card may take the keyboard (§M7.6, point 8). */
const APPROVAL_IDLE_MS = 1_000;

/**
 * How a stored conversation is put back on screen.
 *
 * One rule, applied in all three places that replay one: **the transcript shows
 * what the stream showed.** The stream heads the prompt and nothing else, and
 * it drops reasoning unless asked — so a replay that also wrote `assistant`,
 * `tool` and `(reasoning)` made a resumed session read unlike the session that
 * produced it, which is the whole thing `formatMessage` is here to prevent.
 */
const REPLAY = { labels: "user", reasoning: false } as const;

/** A card has the height of a terminal to share with the transcript above it. */
const CARD_DIFF_LINES = 16;

/**
 * A stored message cut where its parts change kind, so tool lines wear the tool
 * accent and prose does not, as the live turn tagged them.
 */
function partRuns(message: ModelMessage): { role: "assistant" | "tool"; message: ModelMessage }[] {
  const own = message.role === "tool" ? "tool" : "assistant";
  if (!Array.isArray(message.content)) return [{ role: own, message }];

  const runs: { role: "assistant" | "tool"; parts: unknown[] }[] = [];
  for (const part of message.content as readonly unknown[]) {
    const type = (part as { type?: unknown }).type;
    const role = type === "tool-call" || type === "tool-result" ? "tool" : own;
    const last = runs.at(-1);
    if (last?.role === role) last.parts.push(part);
    else runs.push({ role, parts: [part] });
  }
  return runs.map((run) => ({
    role: run.role,
    message: { ...message, content: run.parts } as ModelMessage,
  }));
}

/** Wall-clock, as a prompt wears it: short enough to sit in a margin. */
function clock(at: number): string {
  const time = new Date(at);
  return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
}

export interface Controller {
  store: TuiStore;
  /** A line from the composer: a prompt, or a command when it opens with `/`. */
  submit(line: string): void;
  /**
   * `Esc`, and the first `Ctrl+C` of a turn: aborts it and refuses an open card.
   * True only when this call started the cancel (§8.3.1).
   */
  cancel(): boolean;
  answerApproval(resolution: ApprovalResolution): void;
  /** Answers the open card and stops asking for the rest of this turn. */
  approveRest(): void;
  /** Answers the open card and stops asking about this kind of call at all. */
  approveAlways(): void;
  /** Answers the open card and hands the next question to the classifier. */
  approveAndAuto(): void;
  /** `Shift+Tab`: the next mode this session can reach. Works mid-turn. */
  cycleApprovalMode(): void;
  /** `Ctrl+L`: throw the screen away and draw it again (§8.3.2, ConPTY). */
  repaint(): void;
  /**
   * The mouse selection, to the clipboard. `false` when it covers nothing, so
   * `Ctrl+C` can go on meaning what it meant (§8.3.5).
   */
  copySelection(): boolean;
  /** Any text to the clipboard — the composer's selection goes this way. */
  copyText(text: string): void;
  /** `Ctrl+O`: the transcript reader, which is the alt screen's only way back. */
  openReader(): void;
  closeReader(): void;
  /** `/` inside the reader, and the keys that edit and settle the box. */
  openSearch(): void;
  typeSearch(typing: string): void;
  closeSearch(): void;
  runSearch(): void;
  /** `n` and `N`: the next match, wrapping. */
  stepSearch(delta: number): void;
  /** `[`: the conversation into the terminal's own scrollback. */
  dumpTranscript(): void;
  /** `e`: the conversation into `$EDITOR`. */
  editTranscript(): void;
  /** A composer edit. Goes through here so the menus follow what is typed. */
  edit(next: { draft: string; cursor: number }): void;
  /** The field outside the composer: one value, typed, then acted on. */
  typeEntry(value: string): void;
  acceptEntry(): void;
  cancelEntry(): void;
  moveOverlay(delta: number): void;
  /** `Tab`: takes the highlighted row. */
  acceptOverlay(index?: number): void;
  /** `Enter`: takes the row, or sends the line when it would add nothing. */
  acceptOrSubmit(): void;
  /**
   * `Ctrl+S` in the `/model` search: the highlighted model for this session
   * only. `Enter` is the one that also saves it as the default (§5.9.1).
   */
  pickForSession(): void;
  /** The same key in the `/effort` list. */
  pickEffortForSession(): void;
  closeOverlay(): void;
  requestExit(code: number): void;
  close(): Promise<void>;
}

export async function createController(
  deps: TuiDeps,
  options: ControllerOptions,
): Promise<Controller> {
  const { theme } = options;

  const store = createTuiStore({
    session: deps.session,
    transcript: [],
    pending: [],
    glyphs: deps.glyphs,
    cwd: deps.location,
    queue: [],
    status: "idle",
    permission: deps.permission,
    modes: deps.modes,
    permissions: {},
    approvalChoice: 0,
    model: { ref: "", id: "", provider: "" },
    draft: "",
    cursor: 0,
    history: [],
    scroll: 0,
    frame: deps.mode,
    ...(deps.frameFallback === undefined ? {} : { frameFallback: deps.frameFallback }),
  });

  let build: TuiBuild | undefined;
  let abort: AbortController | undefined;
  /** What `--model` or `/model` chose, replayed into every later build (`Shift+Tab` too). */
  let modelOverride: string | undefined = deps.model;
  /** What `/effort` chose, the same way; absent is the profile's (§5.9.1). */
  let effortOverride: ReasoningEffort | undefined;
  /**
   * "Yes to everything from here on" — for this turn only, and reset when the
   * next one starts. A blanket approval that outlived the request it was given
   * for would be `--yolo` arrived at by accident.
   */
  let approveEverything = false;
  /** Which slice of the settings a value list should return to on `Esc`. */
  let settingsSection: SettingSection | undefined;

  const approvalIdleMs = deps.approvalIdleMs ?? APPROVAL_IDLE_MS;
  /** When something was last typed; a card waits for the typing to stop. */
  let lastTyped = Number.NEGATIVE_INFINITY;
  const typed = (): void => {
    lastTyped = Date.now();
  };
  /** A question that arrived mid-typing, held until the keyboard goes quiet. */
  let parked: { open: OpenApproval; timer: ReturnType<typeof setTimeout> } | undefined;

  const waitingHint = (open: OpenApproval): string =>
    theme.dim(`${open.request.toolName} is waiting for permission · it opens when you stop typing`);

  const unpark = (): void => {
    if (parked === undefined) return;
    clearTimeout(parked.timer);
    if (store.get().hint === waitingHint(parked.open)) store.update({ hint: undefined });
    parked = undefined;
  };

  /**
   * A card takes the keyboard, so typing as it appears answers it: a digit
   * picks a row and `Enter` takes the first. It waits for a moment of quiet
   * instead, as Codex does, with a line saying why (§M7.6, point 8).
   */
  const showWhenQuiet = (open: OpenApproval): void => {
    const wait = lastTyped + approvalIdleMs - Date.now();
    if (wait > 0) {
      if (parked !== undefined) clearTimeout(parked.timer);
      parked = { open, timer: setTimeout(() => showWhenQuiet(open), wait) };
      store.update({ hint: waitingHint(open) });
      return;
    }

    unpark();
    store.update({
      approval: open,
      // Every card opens on its least committing row. Carrying the cursor
      // over from the last question would put it wherever somebody left it,
      // which for one of the rows means "and change the mode too".
      approvalChoice: 0,
      // The card is the more committing question; a menu or the reader under
      // it would take the same arrows.
      overlay: undefined,
      viewer: undefined,
    });
  };

  /**
   * The person at the keyboard, as an `ApprovalHandler`.
   *
   * The same seam `terminalApproval` uses in the CLI, with a card instead of a
   * question on stderr: the handler parks a promise in the state and the
   * component resolves it. Nothing about the chain is decided here — the CLI
   * composes the classifier in front of this one (§5.13).
   */
  const human: ApprovalHandler = (request) => {
    if (approveEverything) {
      return Promise.resolve<ApprovalResolution>({
        decision: "approved",
        reason: "approved for the rest of this turn",
      });
    }

    return new Promise<ApprovalResolution>((resolve) => {
      const open: OpenApproval = {
        request,
        diff:
          request.change === undefined
            ? undefined
            : formatChange(request.change, { theme, maxLines: CARD_DIFF_LINES }),
        resolve: (resolution) => {
          if (parked?.open === open) unpark();
          store.update({ approval: undefined, approvalChoice: 0 });
          resolve(resolution);
        },
      };
      showWhenQuiet(open);
    });
  };

  /**
   * A new agent against the same workspace, then the old one closed.
   *
   * That order is the point: a `/model` naming something the registry cannot
   * resolve throws, and closing first would leave the application with no agent
   * and a live conversation.
   */
  const rebuild = async (overrides: { session?: Session } = {}): Promise<void> => {
    const next = await deps.buildAgent({
      session: overrides.session ?? store.get().session,
      // Handed over as a question, not as an answer. This is the whole of why
      // `Shift+Tab` can land in the middle of a turn: the mode a call is judged
      // by is read when the call happens, so changing it never needs another
      // build — and another build would close the tool registry this turn is
      // using (§8.3.1, rule 6).
      mode: () => store.get().permission,
      modes: deps.modes,
      // Asked the same way and for the same reason: a rule granted on the card
      // has to hold for the next call of this turn, not the next build.
      permissions: () => store.get().permissions,
      human,
      ...(modelOverride === undefined ? {} : { model: modelOverride }),
      ...(effortOverride === undefined ? {} : { effort: effortOverride }),
    });

    const previous = build;
    build = next;
    await previous?.close();

    store.update({
      model: {
        ref: next.modelRef,
        id: next.modelId,
        provider: next.providerName,
        ...(next.effort === undefined ? {} : { effort: next.effort }),
      },
      contextLimit: next.contextLimit,
      contextPolicy: next.contextPolicy,
      classifierProblem: next.classifierProblem,
    });
  };

  /**
   * A build for a session being taken up — at start and on `/resume` — that
   * carries on with the model and effort it last ran on (§5.9.1). One that can
   * no longer be used leaves the choice as it was, and the answer says why.
   */
  const rebuildFor = async (session: Session): Promise<string | undefined> => {
    const resumed = deps.resumeModel?.(session) ?? {};
    if (resumed.model === undefined) {
      await rebuild({ session });
      return undefined;
    }

    const kept = { model: modelOverride, effort: effortOverride };
    modelOverride = resumed.model;
    effortOverride = resumed.effort;
    try {
      await rebuild({ session });
      return undefined;
    } catch (error) {
      modelOverride = kept.model;
      effortOverride = kept.effort;
      await rebuild({ session });
      return `this session ran on ${resumed.model}, which cannot be used now (${problem(error)}) — continuing on ${store.get().model.ref}`;
    }
  };

  // Most of what the front end says is its own: a notice, a command's answer,
  // a refusal. A turn's own lines pass their role instead.
  const say = (lines: readonly string[], role: TranscriptRole = "system"): void =>
    store.append(lines, role);

  const fail = (text: string): void => say([theme.danger(text)], "error");

  /**
   * A prompt as the frame shows it: a marker, the words in bold, and a blank
   * row either side that the band paints with them.
   */
  const promptBlock = (text: string, at?: number | undefined): TranscriptLine[] => {
    const marker = `${glyphsFor(deps.glyphs).prompt} `;
    const rows = text.split("\n").map((row, index) => {
      const lead = index === 0 ? marker : "  ";
      // The marker and the indent are how the block looks, not what was asked,
      // so a selection starts after them (§8.3.5).
      return { text: theme.bold(`${lead}${row}`), lead: lead.length };
    });

    return [{ text: "" }, ...rows, { text: "" }].map((line, index) => ({
      ...line,
      role: "user" as const,
      ...(index === 1 && at !== undefined ? { right: theme.dim(clock(at)) } : {}),
    }));
  };

  /**
   * The model's words as the frame shows them: a dot on the first line of a
   * block, the rest indented under it. The marks are not selectable. A table
   * becomes a line per row, which the frame fits when it draws (§8.1).
   */
  const proseRows = (lines: readonly MarkdownLine[], opensBlock: boolean): TranscriptLine[] =>
    lines
      .flatMap((line) =>
        typeof line === "string"
          ? [{ text: line }]
          : line.rows.map((text, row) => ({ text, table: { block: line, row } })),
      )
      .map(({ text, ...table }, index) => {
        const lead = index === 0 && opensBlock ? `${glyphsFor(deps.glyphs).message} ` : "  ";
        return { text: `${lead}${text}`, role: "assistant" as const, lead: lead.length, ...table };
      });

  /**
   * Tool lines with the same dot on every call. A call starts at the margin and
   * what came back arrives indented under it, so only the call needs marking.
   */
  const toolRows = (lines: readonly string[]): TranscriptLine[] => {
    const mark = `${glyphsFor(deps.glyphs).message} `;
    return lines.map((text) =>
      /^\S/.test(stripAnsi(text))
        ? { text: `${mark}${text}`, role: "tool" as const, lead: mark.length }
        : { text, role: "tool" as const },
    );
  };

  /** Settled tool lines, spaced by the rule everything else is. */
  const sayTools = (lines: readonly string[]): void => {
    if (lines.length === 0) return;
    const transcript = store.get().transcript;
    const added = spaced(transcript[transcript.length - 1], toolRows(lines));
    store.update({ transcript: [...transcript, ...added] });
  };

  /**
   * One write to the clipboard, and the hint that says how it went.
   *
   * The hint also names the key that gives the drag back to the terminal: the
   * in-app selection is the default, and the other one has to be findable
   * without reading a manual (§8.3.5).
   */
  const copyToClipboard = async (text: string): Promise<void> => {
    const clipboard = deps.clipboard;
    if (clipboard === undefined) {
      store.update({ hint: "there is no clipboard in this front end" });
      return;
    }

    const count = `${[...text].length} ${[...text].length === 1 ? "character" : "characters"}`;
    try {
      const receipt = await clipboard.copy(text);
      const said = receipt.confirmed
        ? `copied ${count} (${receipt.via})`
        : `sent ${count} (${receipt.via}, unconfirmed)`;
      store.update({ hint: `${said} · ${deps.nativeSelectKey}+drag: terminal selection` });
    } catch (error) {
      store.update({ hint: `could not copy: ${problem(error)}` });
    }
  };

  /** What the selection covers, copied; `false` when it covers nothing. */
  const copySelection = (): boolean => {
    const state = store.get();
    const range = state.selection === undefined ? undefined : selectionRange(state.selection);
    if (range === undefined) return false;

    const text = selectedText([...state.transcript, ...state.pending], range);
    if (text.trim() === "") return false;

    void copyToClipboard(text);
    return true;
  };

  /**
   * `/copy` — the last answer as the model wrote it, not as it is drawn.
   *
   * The source rather than the screen: a code block pasted into an editor
   * should come with its fences and its indentation, and the rendered form has
   * neither (§8.3.4).
   */
  const copyLastAnswer = (): void => {
    const messages = store.get().session.messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role !== "assistant") continue;

      const text =
        typeof message.content === "string"
          ? message.content
          : message.content
              .filter((part) => part.type === "text")
              .map((part) => (part as { text: string }).text)
              .join("");
      if (text.trim() === "") continue;

      void copyToClipboard(text);
      return;
    }
    say([theme.dim("nothing to copy yet — the model has not answered in this session")]);
  };

  /**
   * A stored conversation as the stream drew it, read from the log's records
   * rather than its messages: the clock, the verdicts, the diffs and the line a
   * turn ended with live in records of their own (§8.1).
   */
  const replay = (
    records: readonly SessionRecord[],
    tools?: TuiBuild["tools"] | undefined,
  ): TranscriptLine[] => {
    const changes = new Map<string, FileChange>();
    const verdicts = new Map<string, Verdict>();
    for (const record of records) {
      if (record.type === "change") changes.set(record.toolCallId, record.change);
      // A person answered on a card, which the transcript never shows.
      if (record.type === "approval" && record.decidedBy !== "user") {
        verdicts.set(record.toolCallId, record);
      }
    }

    const lines: TranscriptLine[] = [];
    let steps: ModelMessage[] = [];
    let usage: Usage = {};

    // Spaced by the same rule the live transcript is.
    const push = (next: readonly TranscriptLine[]): void => {
      lines.push(...spaced(lines[lines.length - 1], next));
    };

    // Each answer under the call it answers, the way the live turn showed it —
    // the log keeps them in two messages because the model's API requires that.
    // No blank line between steps: the live turn draws them back to back.
    const flush = (): void => {
      for (const message of pairToolResults(steps)) {
        for (const run of partRuns(message)) {
          const options = { theme, ...REPLAY, changes, verdicts, ...(tools === undefined ? {} : { tools }) };
          if (run.role === "assistant") {
            // Tables stay tables, fitted when drawn, as they were live (§8.1).
            const drawn = formatMessage(run.message, { ...options, deferTables: true });
            if (drawn.length > 0) push(proseRows(drawn, true));
          } else {
            const drawn = formatMessage(run.message, options);
            if (drawn.length > 0) push(toolRows(drawn));
          }
        }
      }
      steps = [];
    };

    for (const record of records) {
      switch (record.type) {
        case "message":
          if (record.message.role !== "user") {
            steps.push(record.message);
            break;
          }
          flush();
          usage = {};
          push([
            ...promptBlock(messageBody(record.message.content, tools), record.ts),
            ...tag([""], "system"),
          ]);
          break;
        case "usage":
          usage = addUsage(usage, record.usage);
          break;
        case "compaction":
          flush();
          push(
            tag(
              [formatCompaction(record.droppedMessages, record.tokensBefore, record.tokensAfter, theme)],
              "tool",
            ),
          );
          break;
        case "finish":
          flush();
          // A turn that failed ended on its error, not on a `stop` line.
          push(
            tag(
              record.error === undefined
                ? formatFinish(record.reason, usage, theme)
                : [formatError(record.error, theme, deps.hint)],
              "tool",
            ),
          );
          break;
        default:
          break;
      }
    }
    flush();
    return lines;
  };

  const problem = (error: unknown): string => {
    if (!isAgentError(error)) return error instanceof Error ? error.message : String(error);
    // The core says what is wrong; which command fixes it is the host's to add.
    const advice = deps.hint?.(error);
    return `${error.code}: ${error.message}${advice === undefined ? "" : ` ${advice}`}`;
  };

  /**
   * The half of a standing grant that outlives the process.
   *
   * Runs after the card has been answered, so a slow disk never holds up the
   * turn, and reports both ways: the file it wrote, or why it could not. A
   * grant that silently failed to save would keep its promise for exactly as
   * long as anybody was watching — the session holds either way, so the only
   * thing at stake here is the next session, and that is worth one line.
   */
  const persistGrant = async (grant: StandingGrant): Promise<void> => {
    const settings = deps.settings;
    if (settings === undefined) {
      say([theme.dim("this session only — there is nowhere to write it down")]);
      return;
    }

    try {
      // The project's personal file, like Claude Code's `settings.local.json`:
      // a rule about `git push` is a fact about this repository, not about this
      // person everywhere. Outside a project the host falls back to the user's
      // own file and tells us which one it wrote.
      const file =
        grant.rule !== undefined
          ? await settings.addRule(grant.rule, "project")
          : await settings.save({ ...(grant.setting as SettingChange), layer: "project" });
      say([theme.dim(`written to ${file}`)]);
    } catch (error) {
      say([theme.warning(`kept for this session only — ${problem(error)}`)]);
    }
  };

  const busy = (what: string): boolean => {
    if (store.get().status !== "running") return false;
    say([theme.dim(`${what} waits until the turn finishes — press Esc to stop it`)]);
    return true;
  };

  /**
   * Session totals, read back from the store rather than accumulated here.
   *
   * `list()` answers from the head and tail of the log, so this costs a small
   * read per turn and keeps the bar out of the business of adding runs
   * together (§8.3.1, rule 3). A listing that fails is not worth ending a turn
   * over — the number goes stale, nothing else.
   */
  /** The wait for a summary, in the live tail rather than the transcript. */
  const showCompacting = (on: boolean): void => {
    const transcript = store.get().transcript;
    store.update({
      pending: on
        ? spaced(transcript[transcript.length - 1], tag([theme.dim("compacting the conversation…")], "tool"))
        : [],
    });
  };

  const refreshTotals = async (id: string): Promise<void> => {
    try {
      const summary = (await deps.store.list()).find((entry) => entry.id === id);
      if (summary === undefined) return;
      store.update({ costMicros: summary.costMicros, title: summary.title });
    } catch {
      /* the totals are decoration; the conversation is not */
    }
  };

  const titleSession = async (
    session: Session,
    messages: readonly ModelMessage[],
  ): Promise<void> => {
    if (deps.titleRecords === undefined || build === undefined) return;
    try {
      const records = await deps.titleRecords({
        session,
        messages,
        inheritFrom: build.modelRef,
      });
      if (records.length === 0) return;
      await deps.store.append(session.id, records);
    } catch {
      /* a session that ends up named after its first line is not a failure (§5.7) */
    }
  };

  const runTurn = async (prompt: string): Promise<void> => {
    const active = build;
    if (active === undefined) {
      // Said, not swallowed: the prompt is in the history under `↑`.
      fail("no model selected — type /model to pick one, then send this again");
      return;
    }

    const session = store.get().session;
    // Asked before the turn, because after it there is a user message either
    // way and a resumed session must not be re-titled from its middle (§5.7).
    const firstTurn = session.messages.length === 0;
    approveEverything = false;

    store.update((state) => ({
      status: "running",
      hint: undefined,
      transcript: [
        ...state.transcript,
        ...promptBlock(prompt, Date.now()),
        ...tag([""], "system"),
      ],
    }));

    const controller = new AbortController();
    abort = controller;

    /**
     * The whole difference between this and `wraith run`, and the entire value
     * of the frame: settled blocks go to the transcript exactly as the CLI
     * writes them, and the block still being written is redrawn as each of its
     * lines finishes instead of waiting for its closing fence (§8.1).
     */
    // No width: the transcript holds logical lines and the frame wraps them at
    // paint time. Wrapping here would bake the terminal's width at the moment
    // the sentence arrived into a line nobody can re-wrap afterwards, which is
    // the whole reason a resize looks broken in every other Ink front end
    // (§8.3.2). Tables, which cannot be wrapped, come as blocks to be fitted.
    const prose = createProseStream({ theme, deferTables: true });
    let proseOpen = false;
    /** Whether the block being written already has its dot in the transcript. */
    let proseMarked = false;
    /** The tail as last drawn, so a delta that lands mid-line buys no frame. */
    let shownTail: readonly MarkdownLine[] | undefined;
    let shownWaiting = false;
    let inline = "";

    /** Lines of the block in hand, spaced from whatever stands above them. */
    const proseAfter = (above: TranscriptLine | undefined, lines: readonly MarkdownLine[]): TranscriptLine[] =>
      lines.length === 0 ? [] : spaced(above, proseRows(lines, !proseMarked));

    // The card asks and shows the answer, so rendering the approval events as
    // well would say all of it twice — the lesson from M5.
    const format: FormatOptions = {
      approvalsPromptedElsewhere: true,
      tools: active.tools,
      ...(deps.hint === undefined ? {} : { hint: deps.hint }),
    };
    const toolStream = createToolStream({ ...format, theme });
    /** The queue as it was last drawn, so an unchanged one buys no frame. */
    let queued: readonly string[] = [];

    const flushInline = (): void => {
      if (inline === "") return;
      say(inline.split("\n"), "tool");
      inline = "";
    };

    const flushProse = (): void => {
      if (!proseOpen) return;
      const rest = prose.flush();
      proseOpen = false;
      shownTail = undefined;
      shownWaiting = false;
      queued = [];
      const transcript = store.get().transcript;
      const added = proseAfter(transcript[transcript.length - 1], rest);
      proseMarked = false;
      store.update({ transcript: [...transcript, ...added], pending: [] });
    };

    /** Calls still waiting their turn, in the live tail rather than the transcript. */
    const showQueue = (open: readonly string[]): void => {
      if (open.length === queued.length && open.every((line, at) => line === queued[at])) return;
      queued = [...open];
      const transcript = store.get().transcript;
      store.update({ pending: spaced(transcript[transcript.length - 1], toolRows(queued)) });
    };

    /** Whatever the queue is still holding when a turn ends some other way. */
    const flushTools = (): void => {
      const abandoned = toolStream.flush();
      queued = [];
      sayTools(abandoned);
    };

    try {
      const stream = run(active.agent, { session, prompt }, { signal: controller.signal });

      let step = await stream.next();
      while (step.done !== true) {
        const event = step.value;

        if (event.type === "text-delta") {
          proseOpen = true;
          const settled = prose.push(event.text);
          // Line by line, not token by token (§8.1): most deltas land mid-line
          // and leave the tail as it was, so they cost no update and no frame.
          const tail = prose.pending();
          // Nothing of the block on screen yet, so a mark that more is coming.
          const waiting = tail.length === 0 && prose.holding();
          if (settled.length === 0 && tail === shownTail && waiting === shownWaiting) {
            step = await stream.next();
            continue;
          }
          shownTail = tail;
          shownWaiting = waiting;
          const before = store.get().transcript;
          const added = proseAfter(before[before.length - 1], settled);
          if (added.length > 0) proseMarked = true;
          const transcript = added.length === 0 ? before : [...before, ...added];
          const live = waiting ? [theme.dim("…")] : tail;
          store.update({ transcript, pending: proseAfter(transcript[transcript.length - 1], live) });
          step = await stream.next();
          continue;
        }

        // Anything that is not prose is structure, so the paragraph in hand is
        // finished whether or not a blank line arrived to say so.
        flushProse();

        // One remembered number, never a sum: the window holds this
        // conversation, not every request the session ever made (§5.16.1).
        if (event.type === "step-finish") {
          store.update({ lastInputTokens: event.stepUsage.inputTokens });
        }

        // Tens of silent seconds read as a hang, and a hang gets Esc (§5.11).
        if (event.type === "compaction-start") {
          showCompacting(true);
          step = await stream.next();
          continue;
        }
        if (event.type === "compaction" || event.type === "compaction-failed") {
          showCompacting(false);
        }

        /**
         * A call and its result are two events with a whole step between them,
         * and the loop announces every call of a step before running any of
         * them. What is settled goes to the transcript and freezes; what is
         * still queued goes to the live tail, where it is redrawn until its
         * turn comes (§8.1).
         */
        const tools = toolStream.push(event);
        if (tools.committed.length > 0) {
          flushInline();
          sayTools(tools.committed);
        }
        showQueue(tools.open);
        if (!tools.passthrough) {
          step = await stream.next();
          continue;
        }

        const rendered = formatEvent(event, theme, format);
        if (rendered.inline !== undefined) inline += rendered.inline;
        if (rendered.lines !== undefined && rendered.lines.length > 0) {
          flushInline();
          say(rendered.lines, "tool");
        }
        // A sign-in that ended while we were running: the fix is one command away.
        if (
          event.type === "error" &&
          event.error.code === "config/not-signed-in" &&
          deps.signIn !== undefined
        ) {
          say([theme.dim("/provider signs in from here")]);
        }

        step = await stream.next();
      }

      flushTools();
      flushInline();
      flushProse();

      const result = step.value;

      // Rule 1 (§8.3.1): the next turn continues from what the run returned.
      // Compaction may have rewritten the history mid-run, and re-reading the
      // log would be a second road to the same place — the illness
      // `applyCompaction` already cured once in this project (§5.11). The meta
      // and the prompt come from the records: without them every turn looked
      // like a model change and re-sent a fresh prompt (§M7.6, point 16).
      const advanced: Session = {
        ...applyRecords(session, result.records),
        messages: result.messages,
      };
      store.update({ session: advanced });

      // The loop produces records and stores nothing itself, so this is the
      // only place the log grows (§5.7).
      await deps.store.append(session.id, result.records);

      if (firstTurn) {
        // Not awaited: a name is worth a model call, never a wait. The totals
        // are refreshed again when it lands, because that call costs money too.
        void titleSession(advanced, result.messages).then(() => refreshTotals(session.id));
      }
      await refreshTotals(session.id);
    } catch (error) {
      // Before the failure line, so a call that never answered is accounted for
      // above the reason it never answered.
      flushTools();
      flushInline();
      flushProse();
      fail(problem(error));
    } finally {
      abort = undefined;
      // A card left open would hold a promise nobody is going to answer, and
      // the next turn would deadlock on a question already off the screen.
      (store.get().approval ?? parked?.open)?.resolve({
        decision: "denied",
        reason: "the turn ended before this was answered",
      });
      store.update({ status: "idle", pending: [], approvalChoice: 0 });
    }
  };

  /** One turn after another until the queue runs dry (§8.3.1, rule 2). */
  const drive = async (first: string): Promise<void> => {
    let next: string | undefined = first;
    while (next !== undefined) {
      await runTurn(next);
      const queue = store.get().queue;
      next = queue[0];
      if (next !== undefined) store.update({ queue: queue.slice(1) });
    }
  };

  const modelLines = (): string[] => {
    const model = store.get().model;
    return [
      `${theme.label("model")} ${model.provider}:${model.id}${
        model.ref === model.id ? "" : theme.dim(` (${model.ref})`)
      }`,
      `${theme.label("effort")} ${model.effort ?? theme.dim("default")}`,
      ...(deps.modelProfiles.length === 0
        ? []
        : [theme.dim("profiles:"), ...deps.modelProfiles.map((profile) => `  ${profile}`)]),
      theme.dim("type /model and a few letters to search the catalog; Enter on a row switches and saves it as your default, Ctrl+S switches for this session only"),
    ];
  };

  /**
   * An effort the catalog does not list for the new model is kept and sent —
   * the catalog shapes menus and never refuses (§5.9.1) — but it is said.
   */
  const effortWarning = (): string[] => {
    // What the build sends, not what this session chose: a level can come from `defaultEffort`.
    const effort = store.get().model.effort;
    const listed = build?.efforts;
    if (effort === undefined || effort === "provider-default" || listed === undefined) return [];
    return effortLevels(listed).includes(effort as never)
      ? []
      : [theme.warning(`the catalog does not list ${effort} for this model — it is sent anyway`)];
  };

  /**
   * `again` is the same pick, taken up once its provider has a key: a model
   * chosen from a provider nobody connected leads to the key, not to an error
   * and a second try (§5.9.1).
   */
  const switchModel = async (ref: string, again: () => void): Promise<boolean> => {
    if (busy("/model")) return false;

    const previous = modelOverride;
    modelOverride = ref;
    try {
      await rebuild();
      const model = store.get().model;
      say([theme.success(`model → ${model.provider}:${model.id}`), ...effortWarning()]);
      return true;
    } catch (error) {
      modelOverride = previous;
      const provider = keylessProvider(error);
      if (provider === undefined) {
        fail(problem(error));
        return false;
      }
      say([theme.warning(`${provider} has no API key yet`)]);
      connect({ name: provider, signsIn: false }, again);
      return false;
    }
  };

  /** `Ctrl+S` in the search: the switch, and nothing kept. */
  const useForSession = async (ref: string): Promise<void> => {
    if (await switchModel(ref, () => void useForSession(ref))) {
      say([theme.dim("this session only — your default is unchanged")]);
    }
  };

  /**
   * The half of a pick that outlives the session, for a model or an effort: the
   * user's own file, never the project's (§8.3.1, rule 5). `undefined` takes
   * the key back out. A model goes to `defaultModel`, not `models.default` —
   * the second is a profile that happens to be called "default".
   */
  const keepDefault = async (path: string, value: string | undefined): Promise<void> => {
    const settings = deps.settings;
    if (settings === undefined) {
      say([theme.dim("this session only — nothing here can write settings")]);
      return;
    }
    try {
      const file = await settings.save({ path, value, layer: "user" });
      say([theme.dim(`${value === undefined ? "default cleared" : "saved as your default"} — ${file}`)]);
      // Asked of the merged config: a project's file or the environment sits
      // above the user's, and a save that changes nothing here must say so.
      const inForce = (await settings.values([path]))[path];
      if (inForce !== value) {
        say([
          theme.warning(
            `a setting above it (this project's config, or the environment) says ${String(inForce)} — new sessions here start on that`,
          ),
        ]);
      }
    } catch (error) {
      say([theme.warning(`this session only — ${problem(error)}`)]);
    }
  };

  /** `Enter` in the search and a sent `/model <ref>`: the switch, then the default. */
  const setModel = async (ref: string): Promise<void> => {
    if (ref === "") {
      say(modelLines());
      return;
    }
    // The history and the transcript stay; only the model changed. Saved after
    // the switch, so a model that cannot be built never becomes the default.
    const current = build !== undefined && store.get().model.ref === ref;
    if (current || (await switchModel(ref, () => void setModel(ref)))) await keepDefault("defaultModel", ref);
  };

  const effortLines = (): string[] => {
    const current = store.get().model.effort;
    const listed = build?.efforts;
    return [
      `${theme.label("effort")} ${current ?? theme.dim("default")}`,
      theme.dim(
        listed === undefined
          ? `levels: ${effortLevels(undefined).join(", ")} — the catalog does not list any for this model`
          : `levels: ${effortLevels(listed).join(", ")}`,
      ),
      ...(build?.reasons === false ? [theme.dim("the catalog says this model does not reason")] : []),
    ];
  };

  /** `Enter` in the list and a sent `/effort <level>`: the switch, then the default. */
  const setEffort = async (level: string): Promise<void> => {
    if (!(await switchEffort(level))) return;
    await keepDefault("defaultEffort", level === "default" ? undefined : level);

    // A profile's own effort beats the saved default, so the save changes nothing for it.
    const models = (await deps.settings?.values(["models"]).catch(() => undefined))?.["models"] as
      | Record<string, { reasoning?: string }>
      | undefined;
    const own = models?.[store.get().model.ref]?.reasoning;
    if (own !== undefined && own !== level) {
      say([theme.warning(`this profile sets its own effort (${own}) — new sessions on it start on that`)]);
    }
  };

  /** The switch alone: this session, remembered in its log and taken up on resume (§5.9.1). */
  const switchEffort = async (level: string): Promise<boolean> => {
    if (level === "") {
      say(effortLines());
      return false;
    }
    if (level !== "default" && !isEffortLevel(level)) {
      fail(`unknown effort "${level}" — one of ${effortLevels(undefined).join(", ")}, or default`);
      return false;
    }
    if (busy("/effort")) return false;

    const previous = effortOverride;
    // Said by name: left undefined, the build would take `defaultEffort` and reset nothing.
    effortOverride = level === "default" ? "provider-default" : level;

    try {
      await rebuild();
      say([
        theme.success(`effort → ${store.get().model.effort ?? "default"}`),
        ...effortWarning(),
        ...(build?.reasons === false ? [theme.dim("the catalog says this model does not reason")] : []),
      ]);
      return true;
    } catch (error) {
      effortOverride = previous;
      fail(problem(error));
      return false;
    }
  };

  /** `Ctrl+S` in the list: the switch, and nothing kept. */
  const effortForSession = async (level: string): Promise<void> => {
    if (await switchEffort(level)) say([theme.dim("this session only — your default is unchanged")]);
  };

  const startNewSession = async (): Promise<void> => {
    if (busy("/new")) return;

    try {
      const session = await deps.newSession();
      await rebuild({ session });
      store.update({
        session,
        queue: [],
        costMicros: undefined,
        title: undefined,
        lastInputTokens: undefined,
      });
      // The transcript is not cleared: in the classic frame it is the
      // terminal's own scrollback, and lines already printed cannot be taken
      // back. A rule, not an omission (§8.3.2).
      say(["", theme.label(`— new session ${session.id} —`), ""]);
    } catch (error) {
      fail(problem(error));
    }
  };

  const contextLines = (): string[] => {
    const state = store.get();
    const meter = contextMeter(state);
    if (meter === undefined) {
      return [
        theme.dim("no context window known for this model, so there is no meter to draw"),
      ];
    }
    return [
      `${theme.label("context")} ${String(contextPercent(meter))}% of the compaction threshold`,
      theme.dim(
        `  ${String(meter.used)} tokens used, ${String(meter.threshold)} before compaction, ${String(meter.limit)} in the window`,
      ),
    ];
  };

  /**
   * `/compact [note]`: the summary the loop writes at the threshold, asked for
   * now (§5.11). It goes through the compactor's own `compactNow`, so the tail
   * it keeps and the bill it writes are the automatic ones; the note only says
   * what the summary should hold on to.
   */
  const compactNow = async (note?: string): Promise<void> => {
    if (busy("/compact")) return;

    const compactor = build?.agent.compactor;
    if (compactor === undefined) {
      say([theme.dim("compaction is off: no context window is known for this model")]);
      return;
    }
    if (compactor.compactNow === undefined) {
      say([theme.dim("this compactor only compacts on its own, at the threshold")]);
      return;
    }

    const state = store.get();
    const session = state.session;
    // A null after the model was asked is an empty summary, not a short session;
    // the loop tells the two apart the same way.
    let asked = false;
    try {
      const result = await compactor
        .compactNow(
          {
            messages: session.messages,
            ...(state.lastInputTokens === undefined
              ? {}
              : { lastInputTokens: state.lastInputTokens }),
            onStart: () => {
              asked = true;
              showCompacting(true);
            },
          },
          note,
        )
        .finally(() => showCompacting(false));

      if (result === null) {
        say([
          theme.dim(
            asked
              ? "the summary came back empty — the history is left as it is"
              : "nothing to compact — the session is too short",
          ),
        ]);
        return;
      }

      // Rebuilt from the decision, never taken from the compactor: the live
      // history and the one a reload projects have to be the same by
      // construction. The loop does this too, and both go through the one
      // function that defines it (§5.11).
      const messages = applyCompaction(session.messages, result);
      await deps.store.append(session.id, [
        {
          type: "compaction",
          summary: result.summary,
          keptMessages: result.keptMessages,
          droppedMessages: result.droppedMessages,
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
        },
        { type: "usage", usage: result.usage },
      ]);

      store.update({
        session: { ...session, messages, updatedAt: Date.now() },
        lastInputTokens: result.tokensAfter,
      });
      say([
        theme.dim(
          `compacted ${String(result.droppedMessages)} messages, ${String(result.tokensBefore)} → ${String(result.tokensAfter)} tokens`,
        ),
      ]);
      await refreshTotals(session.id);
    } catch (error) {
      fail(problem(error));
    }
  };

  /**
   * `/tui` — say which frame is drawing, or ask for the other one.
   *
   * With no argument it answers rather than toggling, and that is the whole
   * point of the command existing in this shape: when the fullscreen frame
   * failed to start, the fallback is silent from then on, and asking has to be
   * the way to find out. Claude Code arrived at the same answer after shipping
   * the silent version first.
   *
   * Session-scoped, like `/model`: the file is written only when somebody says
   * so, and then with the file named on screen (§8.3.1, rule 5).
   */
  const switchFrame = (argument: string): void => {
    const current = store.get();

    if (argument === "") {
      const fallback = current.frameFallback;
      say([
        theme.label(`frame: ${current.frame}`),
        ...(fallback === undefined ? [] : [theme.warning(fallback)]),
        theme.dim(`/tui ${current.frame === "fullscreen" ? "classic" : "fullscreen"} switches`),
      ]);
      return;
    }

    if (!FRAME_MODES.includes(argument as FrameMode)) {
      say([
        theme.danger(`unknown frame: ${argument}`),
        theme.dim(`/tui takes ${FRAME_MODES.join(" or ")}`),
      ]);
      return;
    }

    const wanted = argument as FrameMode;
    if (wanted === current.frame) {
      say([theme.dim(`already drawing the ${wanted} frame`)]);
      return;
    }

    // The fallback note is cleared here on purpose: it explained a frame the
    // user has now overruled, and leaving it would make `/tui` keep blaming a
    // failure for a mode they chose.
    store.update({ frameRequest: wanted, frameFallback: undefined, viewer: undefined });
  };

  /**
   * `Ctrl+O` — the transcript reader.
   *
   * Only the fullscreen frame has anything to read with. The classic one *is*
   * the terminal's scrollback, so there the honest answer is to say so rather
   * than to draw a second copy of the conversation underneath the first.
   */
  const openReader = (): void => {
    if (store.get().frame !== "fullscreen") {
      say([
        theme.dim(
          "this frame writes into the terminal's own scrollback — scroll it, or /tui fullscreen for the reader",
        ),
      ]);
      return;
    }
    store.update({
      viewer: { query: "", matches: [], match: -1 },
      overlay: undefined,
      hint: undefined,
    });
  };

  const withViewer = (change: (viewer: Viewer) => Partial<TuiState>): void => {
    const viewer = store.get().viewer;
    if (viewer === undefined) return;
    store.update(change(viewer));
  };

  /**
   * Run on `Enter`, not as the query is typed.
   *
   * Matching strips the colour out of every line, so an incremental search is
   * `O(the whole conversation)` per keystroke — the cost the wrap cache exists
   * to avoid paying twice (§8.3.2). A pager settles on Enter anyway.
   */
  const runSearch = (): void => {
    const state = store.get();
    const viewer = state.viewer;
    if (viewer === undefined || viewer.typing === undefined) return;

    const query = viewer.typing;
    const matches = findMatches(state.transcript, query);
    const first = matches[0];
    store.update({
      viewer: { query, typing: undefined, matches, match: first === undefined ? -1 : 0 },
      ...(first === undefined ? {} : { reveal: first }),
    });
  };

  const stepSearch = (delta: number): void => {
    withViewer((viewer) => {
      if (viewer.matches.length === 0) return {};
      const match = stepMatch(viewer.matches, viewer.match, delta);
      const line = viewer.matches[match];
      return {
        viewer: { ...viewer, match },
        ...(line === undefined ? {} : { reveal: line }),
      };
    });
  };

  /**
   * The two escapes from the alternate screen.
   *
   * Both close the reader, because both end somewhere other than in it: one
   * leaves the conversation behind for the terminal to scroll, the other hands
   * it to another program. `startTui` performs them with the tree down (§8.3.2).
   */
  const dumpTranscript = (): void => {
    store.update({ suspend: "scrollback", viewer: undefined });
  };

  const editTranscript = (): void => {
    const editor = deps.editor;
    if (editor === undefined) {
      say([theme.dim("no editor available in this front end")]);
      return;
    }

    if (editor.needsTerminal) {
      store.update({ suspend: "editor", viewer: undefined });
      return;
    }

    // It opens a window of its own, so there is nothing to stand down for and
    // the reader stays exactly where it was.
    void editor.open(transcriptText(store.get())).then(
      () => say([theme.dim("opened in your editor")]),
      (error: unknown) => fail(`could not open an editor: ${problem(error)}`),
    );
  };

  /**
   * Title first, unlike `wraith sessions list`, which leads with the id: a
   * panel is narrow and truncates from the right, so the column that identifies
   * the session to a person has to be the one that survives.
   */
  const openSessionPicker = async (): Promise<void> => {
    if (busy("/resume")) return;

    try {
      const summaries = await deps.store.list();
      const rows: SelectRow<string>[] = summaries
        .filter((summary) => summary.id !== store.get().session.id)
        .map((summary) => ({
          value: summary.id,
          label: summary.title ?? theme.dim("(no title)"),
          hint: theme.dim(
            `${timestamp(summary.updatedAt)}  ${String(summary.messageCount)} msg  ${formatCost(summary.costMicros)}`,
          ),
        }));

      if (rows.length === 0) {
        say([theme.dim("no other session in this project yet")]);
        return;
      }

      store.update({
        overlay: {
          kind: "sessions",
          title: theme.label(`sessions in ${deps.cwd}`),
          rows,
          index: 0,
          modal: true,
        },
      });
    } catch (error) {
      fail(problem(error));
    }
  };

  /**
   * The settings screen: what each knob is worth, and what it can be.
   *
   * Values come from the host on every open rather than from a snapshot taken
   * at startup, so a file edited elsewhere — or by the card's standing grant a
   * minute ago — shows what it says now.
   */
  const openSettings = async (section?: SettingSection): Promise<void> => {
    const settings = deps.settings;
    if (settings === undefined) {
      say([theme.dim("no config file is reachable from here")]);
      return;
    }

    settingsSection = section;
    const wanted = settingsIn(section);
    try {
      const values = await settings.values(wanted.map((setting) => setting.path));
      store.update({
        overlay: {
          kind: "settings",
          title: theme.label(section === undefined ? "settings" : `${section} settings`),
          rows: wanted.map((setting) => ({
            value: setting.path,
            label: setting.label,
            hint: theme.dim(`${labelFor(setting, values[setting.path])}  ·  ${setting.help}`),
          })),
          index: 0,
          modal: true,
          ...(section === undefined ? {} : { subject: section }),
        },
      });
    } catch (error) {
      fail(problem(error));
    }
  };

  /** The second list: what one setting can be. Its rows are the schema's words. */
  const openSettingValues = (path: string): void => {
    const setting = settingAt(path);
    if (setting === undefined) return;

    store.update({
      overlay: {
        kind: "values",
        title: theme.label(setting.label),
        rows: setting.choices.map((choice) => ({
          // Rows carry strings, so the value travels encoded and comes back
          // parsed — `false` and `"false"` are different settings.
          value: JSON.stringify(choice.value),
          label: choice.label,
        })),
        index: 0,
        modal: true,
        subject: path,
      },
    });
  };

  /**
   * Writing one setting, and saying what that did to *this* session.
   *
   * The last line is the point. A screen that writes a file and says nothing
   * leaves the reader to guess whether the thing they just changed is in force,
   * and for most of these it is not until something is rebuilt — so the row's
   * promise (`applies`) is repeated here as an outcome rather than assumed.
   */
  const applySetting = async (path: string, encoded: string): Promise<void> => {
    const setting = settingAt(path);
    const settings = deps.settings;
    if (setting === undefined || settings === undefined) return;

    const value: unknown = JSON.parse(encoded);
    store.update({ overlay: undefined });

    try {
      const file = await settings.save({ path, value, layer: setting.layer });

      // The session's own copy, for the one setting the policy reads late. The
      // file is where it lives; this is what makes it true before the next
      // build (§8.2.3).
      if (path === "permissions.workspaceWrites") {
        store.update({
          permissions: { ...store.get().permissions, workspaceWrites: value as "ask" | "allow" },
        });
      }

      say([
        theme.success(`${setting.label} → ${labelFor(setting, value)}`),
        theme.dim(`written to ${file}`),
      ]);

      if (setting.applies === "rebuild") {
        if (store.get().status === "running") {
          say([theme.dim("takes effect at the next build — this turn keeps the old setting")]);
          return;
        }
        await rebuild();
        say([theme.dim("rebuilt, so it is in force now")]);
      } else if (setting.applies === "restart") {
        say([theme.dim("takes effect the next time wraith starts")]);
      }
    } catch (error) {
      fail(problem(error));
    }
  };

  /**
   * Asking for a few values in a row, then doing something with them.
   *
   * A queue rather than a screen per question: every flow that needs typing
   * needs the same three keys, and the difference between them is what happens
   * at the end. Nothing here is remembered once `done` has run — a flow that
   * kept its answers would be keeping an API key alive for the session.
   */
  interface EntryStep {
    field: string;
    title: string;
    label: string;
    secret?: boolean;
    optional?: boolean;
  }

  let flow:
    | {
        steps: readonly EntryStep[];
        at: number;
        answers: Record<string, string>;
        done: (answers: Record<string, string>) => Promise<void>;
        /** What `Esc` has to stop besides the field — a sign-in still listening. */
        cancelled?: (() => void) | undefined;
      }
    | undefined;

  const showStep = (): void => {
    const step = flow?.steps[flow.at];
    if (flow === undefined || step === undefined) return;
    store.update({
      entry: {
        title: step.title,
        label: step.label,
        value: "",
        cursor: 0,
        secret: step.secret === true,
        optional: step.optional === true,
      },
      overlay: undefined,
    });
  };

  const askAll = (
    steps: readonly EntryStep[],
    done: (answers: Record<string, string>) => Promise<void>,
    cancelled?: () => void,
  ): void => {
    flow = { steps, at: 0, answers: {}, done, cancelled };
    showStep();
  };

  const endFlow = (): void => {
    flow = undefined;
    store.update({ entry: undefined });
  };

  /** Types that sign in instead of taking a key (§5.17). */
  const signsIn = (type: string | undefined): boolean =>
    type !== undefined && builtinOAuthMethods[type] !== undefined;
  /** What the provider screen last listed, so a taken row knows how it connects. */
  let listed: readonly ProviderStatus[] = [];

  /** The providers and whether each can answer — or just the config's list, from a host that cannot say. */
  const listProviders = async (): Promise<readonly ProviderStatus[]> => {
    if (deps.providers !== undefined) return deps.providers();
    const values = (await deps.settings?.values(["providers"])) ?? {};
    const providers = (values["providers"] ?? {}) as Record<string, { type?: string }>;
    return Object.entries(providers).map(([name, entry]) => ({
      name,
      type: entry.type ?? "?",
      signsIn: signsIn(entry.type),
      ready: false,
      configured: true,
    }));
  };

  const providerHint = (provider: ProviderStatus): string => {
    if (provider.ready) return "connected";
    if (provider.signsIn) {
      return deps.signIn === undefined
        ? `signs in: ${APP_NAME} login ${provider.name}`
        : "sign in with the browser";
    }
    return deps.providers === undefined ? "set its API key" : "needs an API key";
  };

  /** The provider screen: the ones that exist, and the way to add another. */
  const openProviders = async (title = theme.label("providers")): Promise<void> => {
    if (deps.settings === undefined) {
      say([theme.dim("no config file is reachable from here")]);
      return;
    }

    try {
      listed = await listProviders();
      const rows: SelectRow<string>[] = listed.map((provider) => ({
        value: provider.name,
        label: provider.name,
        hint: theme.dim(`${provider.type}  ·  ${providerHint(provider)}`),
      }));

      store.update({
        overlay: {
          kind: "providers",
          title,
          rows: [...rows, { value: "", label: "add a provider…" }],
          index: 0,
          modal: true,
        },
      });
    } catch (error) {
      fail(problem(error));
    }
  };

  /** The model search narrowed to one provider — where a new connection leads. */
  const searchModels = (name: string): void => {
    const draft = `/model ${name}:`;
    store.update({ overlay: undefined, draft, cursor: draft.length, historyIndex: undefined });
    refreshCompletion(draft, draft.length);
    if (store.get().overlay === undefined) {
      say([theme.dim(`nothing to list for ${name} yet — finish the line as ${name}:model`)]);
    }
  };

  /**
   * Where a connection leads: that provider's models — unless the model in use
   * is already one of them, and then there is nothing left to choose. Built
   * again either way, because a key just replaced lives in the new registry.
   */
  const afterConnect = (name: string) => (): void => {
    if (build === undefined || store.get().model.provider !== name) {
      searchModels(name);
      return;
    }
    store.update({ overlay: undefined });
    void rebuild().then(
      () => say([theme.success(`${name} is connected — carry on`)]),
      (error: unknown) => fail(problem(error)),
    );
  };

  /**
   * A browser sign-in, waited for here (§5.9.1). The field stays up the whole
   * time: it is where an address is pasted when the browser cannot come back by
   * itself, and the only thing on screen `Esc` can cancel.
   */
  const signInTo = async (name: string, then: () => void): Promise<void> => {
    store.update({ overlay: undefined });
    if (deps.signIn === undefined) {
      say([theme.dim(`sign in from a terminal: ${APP_NAME} login ${name}`)]);
      return;
    }

    let handle: SignInHandle;
    try {
      handle = await deps.signIn(name);
    } catch (error) {
      fail(problem(error));
      return;
    }

    say([
      theme.dim(
        handle.listening
          ? "the browser should open — if it does not, open this page:"
          : "nothing could listen for the browser — open this page and paste where it ends up:",
      ),
      handle.url,
    ]);

    let stopped = false;
    askAll(
      [
        {
          field: "address",
          title: `sign in to ${name}`,
          label: handle.listening
            ? "waiting for the browser — or paste the address it ended up on:"
            : "paste the address the browser ended up on:",
        },
      ],
      async (answers) => handle.paste(answers["address"] ?? ""),
      () => {
        stopped = true;
        handle.cancel();
      },
    );
    const waiting = flow;

    try {
      await handle.done;
    } catch (error) {
      if (flow === waiting) endFlow();
      if (!stopped) fail(problem(error));
      return;
    }
    // Still open when the browser came back by itself.
    if (flow === waiting) endFlow();
    say([theme.success(`signed in to ${name}`)]);
    then();
  };

  /**
   * Gets a provider to where it can answer, then carries on: to the model list
   * from the provider screen, or back to the pick that was waiting on a key.
   */
  const connect = (provider: { name: string; signsIn: boolean }, then: () => void): void => {
    if (provider.signsIn) {
      void signInTo(provider.name, then);
      return;
    }
    askAll(
      [{ field: "key", title: `key for ${provider.name}`, label: "paste it:", secret: true }],
      async (answers) => {
        if (await writeProvider(provider.name, {}, answers["key"] ?? "")) then();
      },
    );
  };

  /** The provider a build failed on for want of a key, when that is why it failed. */
  const keylessProvider = (error: unknown): string | undefined => {
    if (!isAgentError(error) || error.code !== "config/missing-api-key") return undefined;
    const provider = error.details["provider"];
    return typeof provider === "string" && deps.settings !== undefined ? provider : undefined;
  };

  const openProviderTypes = (): void => {
    store.update({
      overlay: {
        kind: "provider-types",
        title: theme.label("what does it speak"),
        rows: [
          { value: "openrouter", label: "openrouter", hint: theme.dim("one key, many models") },
          {
            value: "openai-compatible",
            label: "openai-compatible",
            hint: theme.dim("Ollama, LM Studio, vLLM, a gateway"),
          },
          {
            value: "openai-codex",
            label: "openai-codex",
            hint: theme.dim("Codex on a ChatGPT subscription, no key"),
          },
        ],
        index: 0,
        modal: true,
      },
    });
  };

  const askNewProvider = (type: string): void => {
    const steps: EntryStep[] = [
      { field: "name", title: `add a ${type} provider`, label: "call it:" },
    ];
    // A sign-in type has a fixed address and no key.
    if (!signsIn(type)) {
      if (type !== "openrouter") {
        steps.push({ field: "baseURL", title: `add a ${type} provider`, label: "base URL:" });
      }
      steps.push({
        field: "key",
        title: `add a ${type} provider`,
        label: "API key:",
        secret: true,
        optional: true,
      });
    }

    askAll(steps, async (answers) => {
      const name = (answers["name"] ?? "").trim();
      if (name === "") {
        say([theme.warning("no name, so nothing was written")]);
        return;
      }
      const written = await writeProvider(
        name,
        { type, ...(answers["baseURL"] ? { baseURL: answers["baseURL"].trim() } : {}) },
        answers["key"] ?? "",
      );
      if (!written) return;
      if (signsIn(type)) void signInTo(name, afterConnect(name));
      else afterConnect(name)();
    });
  };

  /**
   * The config entry and the key, which go to two different files on purpose.
   *
   * The entry is a setting and belongs beside the others; the key is not, and
   * `setConfigValue` refuses it outright — the config files are the shareable
   * ones, and this one lives where the agent cannot read it (§5.14).
   */
  const writeProvider = async (
    name: string,
    fields: Record<string, unknown>,
    key: string,
  ): Promise<boolean> => {
    const settings = deps.settings;
    if (settings === undefined) return false;

    try {
      for (const [field, value] of Object.entries(fields)) {
        const file = await settings.save({
          path: `providers.${name}.${field}`,
          value,
          layer: "user",
        });
        if (field === "type") say([theme.success(`provider ${name} → ${String(value)}`), theme.dim(`written to ${file}`)]);
      }

      if (key.trim() !== "") {
        const file = await settings.saveKey(name, key.trim());
        say([theme.success(`key for ${name} stored`), theme.dim(`written to ${file}`)]);
      }

      // In force already: the host makes its registry again on every write
      // here, so nothing waits for a restart (§5.9.1).
      return true;
    } catch (error) {
      fail(problem(error));
      return false;
    }
  };

  /** What `↑` walks after a resume: this session's prompts, not the last one's. */
  const promptsFrom = (session: Session): string[] =>
    session.messages.flatMap((message) => {
      if (message.role !== "user") return [];
      if (typeof message.content === "string") return [message.content];
      return message.content
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text);
    });

  const resumeSession = async (id: string): Promise<void> => {
    if (busy("/resume")) return;

    try {
      const session = await deps.store.get(id);
      const records = await deps.store.records(id);
      if (session === null || records === null) {
        fail(`no session "${id}" in this project`);
        return;
      }

      const notice = await rebuildFor(session);
      deps.onSession?.(session);
      store.update({
        session,
        queue: [],
        costMicros: undefined,
        title: undefined,
        lastInputTokens: undefined,
        history: promptsFrom(session),
        historyIndex: undefined,
      });

      store.update((state) => ({
        transcript: [
          ...state.transcript,
          ...tag(["", theme.label(`— resumed ${session.id} —`), ""], "system"),
          ...replay(records, build?.tools),
        ],
      }));
      if (notice !== undefined) say([theme.warning(notice)]);
      await refreshTotals(session.id);
    } catch (error) {
      fail(problem(error));
    }
  };

  /** An id prefix beats the picker: typing it is faster than choosing it. */
  const resumeByRef = async (ref: string): Promise<void> => {
    if (ref === "") {
      await openSessionPicker();
      return;
    }

    try {
      const matches = (await deps.store.list()).filter((summary) => summary.id.startsWith(ref));
      const only = matches[0];
      if (only === undefined || matches.length > 1) {
        say([
          theme.danger(
            only === undefined
              ? `no session starts with "${ref}"`
              : `"${ref}" matches ${String(matches.length)} sessions`,
          ),
        ]);
        return;
      }
      await resumeSession(only.id);
    } catch (error) {
      fail(problem(error));
    }
  };

  const renameSession = async (title: string): Promise<void> => {
    const state = store.get();

    if (title === "") {
      say([
        `${theme.label("title")} ${state.title ?? theme.dim("(none yet)")}`,
        theme.dim("/rename <text> names this session"),
      ]);
      return;
    }

    try {
      // `source: "user"` outranks anything the model writes later (§5.7).
      await deps.store.append(state.session.id, [{ type: "title", title, source: "user" }]);
      store.update({ title });
      say([theme.success(`renamed to ${title}`)]);
    } catch (error) {
      fail(problem(error));
    }
  };

  const sessionInfoLines = (): string[] => {
    const state = store.get();
    const model = state.model;

    return [
      `${theme.label("session")} ${state.session.id}`,
      `${theme.label("title")}   ${state.title ?? theme.dim("(none yet)")}`,
      `${theme.label("model")}   ${model.provider}:${model.id}${
        model.ref === model.id ? "" : theme.dim(` (${model.ref})`)
      }`,
      `${theme.label("turns")}   ${String(state.session.messages.length)} messages`,
      `${theme.label("cost")}    ${formatCost(state.costMicros, true)}`,
      `${theme.label("started")} ${timestamp(state.session.createdAt)}`,
    ];
  };

  /**
   * `/auto` and `/yolo` — the same switch `Shift+Tab` throws, plus the one
   * thing a keystroke cannot say: why the mode is not on offer (§8.3.4).
   */
  const toggleMode = (wanted: Exclude<ApprovalMode, "ask">): void => {
    const state = store.get();

    if (state.permission === wanted) {
      if (!state.modes.includes("ask")) {
        say([theme.dim(`permission mode is fixed at ${wanted} in this session`)]);
        return;
      }
      store.update({ permission: "ask" });
      say([theme.success("permissions → ask")]);
      return;
    }

    if (!state.modes.includes(wanted)) {
      say([
        theme.danger(`${wanted} is not available in this session`),
        theme.dim(
          wanted === "yolo"
            ? "start with --yolo, or set permissions.mode to yolo"
            : "start with --auto, or set permissions.classifier.enabled",
        ),
      ]);
      return;
    }

    if (wanted === "auto" && state.classifierProblem !== undefined) {
      say([
        theme.danger(`no classifier in this session: ${state.classifierProblem}`),
        theme.dim("every call would still be asked about, so the mode stays as it is"),
      ]);
      return;
    }

    store.update({ permission: wanted });
    say([theme.success(`permissions → ${wanted}`)]);
  };

  /** `/tools` and `/doctor` are the CLI commands, run by the host (§8.3.4). */
  const report = async (name: "tools" | "doctor"): Promise<void> => {
    if (deps.report === undefined) {
      say([theme.dim(`/${name} is not available in this front end`)]);
      return;
    }
    try {
      // The live mode, not the one the process started in: `/tools` reporting
      // the policy of a session somebody has since left is a lie in a place
      // people go to check exactly that.
      say(await deps.report(name, { yolo: store.get().permission === "yolo" }));
    } catch (error) {
      fail(problem(error));
    }
  };

  const commandRows = (query: string): SelectRow<string>[] =>
    fuzzyRank(COMMANDS, query, (specification) => specification.name).map((specification) => ({
      value: `/${specification.name}`,
      label: `/${specification.name}${specification.args === undefined ? "" : ` ${specification.args}`}`,
      hint: specification.summary,
    }));

  /**
   * What `/model` searches: the host's list, or the profiles alone. Asked on
   * every keystroke rather than kept: a catalog refreshed in the background
   * since is the one somebody searching wants to see.
   */
  const modelOptions = (): readonly ModelOption[] =>
    deps.models?.() ?? deps.modelProfiles.map((profile) => ({ ref: profile, profile: true }));

  /** Stale path listings are dropped: typing outruns the disk. */
  let completionAge = 0;

  const refreshCompletion = (draft: string, cursor: number): void => {
    const state = store.get();
    if (state.approval !== undefined || state.overlay?.modal === true) return;

    const age = (completionAge += 1);
    const span = completionAt(draft, cursor);
    const close = (): void => {
      if (store.get().overlay !== undefined) store.update({ overlay: undefined });
    };

    if (span === undefined) {
      close();
      return;
    }

    if (span.kind !== "paths") {
      const rows =
        span.kind === "commands"
          ? commandRows(span.query)
          : span.kind === "models"
            ? modelRows(modelOptions(), span.query)
            : effortRows(build?.efforts, store.get().model.effort, span.query);
      if (rows.length === 0) {
        close();
        return;
      }
      store.update({
        overlay: {
          kind: span.kind,
          rows,
          index: 0,
          modal: false,
          span,
          // The two keys differ only in what they leave behind, so the list
          // says which is which (§5.9.1).
          ...(span.kind === "models" || span.kind === "efforts" ? { title: theme.dim(PICKER_KEYS) } : {}),
        },
      });
      return;
    }

    if (deps.completePath === undefined) {
      close();
      return;
    }

    void deps
      .completePath(span.query)
      .then((paths) => {
        if (age !== completionAge) return;
        const rows: SelectRow<string>[] = paths.map((path) => ({
          value: `@${path}`,
          label: path,
        }));
        if (rows.length === 0) {
          close();
          return;
        }
        store.update({ overlay: { kind: "paths", rows, index: 0, modal: false, span } });
      })
      .catch(() => {
        /* a listing that failed is a menu that does not open */
      });
  };

  const submitLine = (line: string): void => {
    typed();
    const text = line.trim();
    if (text === "") return;

    store.update((state) => ({
      history: [...state.history, text],
      historyIndex: undefined,
      draft: "",
      cursor: 0,
      hint: undefined,
      overlay: undefined,
    }));

    if (text.startsWith("/")) {
      void command(text);
      return;
    }

    // A turn takes minutes and a composer that stops accepting characters is
    // worse than no queue at all (§8.3.1, rule 2).
    if (store.get().status === "running") {
      store.update((state) => ({ queue: [...state.queue, text] }));
      say([theme.dim(`queued: ${text}`)]);
      return;
    }

    void drive(text);
  };

  const command = async (line: string): Promise<void> => {
    const parsed = parseCommand(line);
    if (parsed === null) return;

    switch (parsed.name) {
      case "help":
        say(helpLines(theme));
        return;
      case "quit":
      case "exit":
        store.update({ exitCode: 0 });
        return;
      case "context":
        say(contextLines());
        return;
      case "tui":
        switchFrame(parsed.rest);
        return;
      case "model":
        await setModel(parsed.rest);
        return;
      case "effort":
        await setEffort(parsed.rest);
        return;
      case "new":
        await startNewSession();
        return;
      case "compact":
        await compactNow(parsed.rest);
        return;
      case "resume":
        await resumeByRef(parsed.rest);
        return;
      case "rename":
        await renameSession(parsed.rest);
        return;
      case "session-info":
        say(sessionInfoLines());
        return;
      case "auto":
        toggleMode("auto");
        return;
      case "yolo":
        toggleMode("yolo");
        return;
      case "tools":
      case "doctor":
        await report(parsed.name);
        return;
      case "config":
        await openSettings();
        return;
      case "classifier":
        await openSettings("classifier");
        return;
      case "provider":
        await openProviders();
        return;
      case "copy":
        copyLastAnswer();
        return;
      default:
        say([
          theme.danger(`unknown command: /${parsed.name}`),
          theme.dim("type /help for the list"),
        ]);
    }
  };

  /** What a start builds: what the session ran on, unless `--model` named one (§5.9.1). */
  const firstBuild = async (): Promise<string | undefined> => {
    if (deps.model === undefined) return rebuildFor(deps.session);
    await rebuild();
    return undefined;
  };

  /**
   * Leads a start that has no agent to one (§5.9.1): the key its model's
   * provider lacks, a provider when none can answer, else a model.
   */
  const setUp = async (reason: unknown): Promise<void> => {
    const keyless = keylessProvider(reason);
    if (keyless !== undefined) {
      say([theme.warning(`${keyless} has no API key yet`)]);
      connect({ name: keyless, signsIn: false }, () => {
        void firstBuild().then(
          () => {
            const model = store.get().model;
            say([theme.success(`model → ${model.provider}:${model.id}`)]);
          },
          (error: unknown) => fail(problem(error)),
        );
      });
      return;
    }

    const providers =
      deps.settings === undefined ? undefined : await deps.providers?.().catch(() => undefined);
    if (providers !== undefined && !providers.some((provider) => provider.ready)) {
      say([
        theme.warning("no provider is connected yet — choose one to connect"),
        theme.dim("/provider opens this list again"),
      ]);
      await openProviders(theme.label("connect a provider"));
      return;
    }

    say([
      theme.warning(
        isAgentError(reason) && reason.code === "model/unknown-alias"
          ? `${reason.message} Pick one below.`
          : "no model selected yet — pick one below",
      ),
    ]);
    // `/model ` typed for them: the same search, so a first pick is not a special road.
    const draft = "/model ";
    store.update({ draft, cursor: draft.length });
    refreshCompletion(draft, draft.length);
    if (store.get().overlay === undefined) {
      say([theme.dim("nothing to list — finish the line as provider:model, or /provider adds a provider")]);
    }
  };

  let resumeNotice: string | undefined;
  /** Why there is no agent yet, when it is something this front end can fix. */
  let unstarted: unknown;
  try {
    resumeNotice = await firstBuild();
  } catch (error) {
    // No model, a default that names nothing here, a provider with no key:
    // states of the front end, not failed starts — what fixes each is on this
    // side of the door. A model asked for by flag is not ours to replace,
    // though the key it lacks is still ours to ask for.
    const unselected =
      deps.model === undefined &&
      isAgentError(error) &&
      (error.code === "model/not-configured" || error.code === "model/unknown-alias");
    if (!unselected && keylessProvider(error) === undefined) throw error;
    unstarted = error;
  }

  say([
    theme.dim(`${deps.version}  ${deps.cwd}`),
    theme.dim(
      `session ${deps.session.id}  ·  ${build === undefined ? "no model" : store.get().model.ref}  ·  /help for commands`,
    ),
    ...deps.notices.map((notice) => theme.warning(notice)),
    ...(resumeNotice === undefined ? [] : [theme.warning(resumeNotice)]),
    "",
  ]);
  if (unstarted !== undefined) await setUp(unstarted);
  else {
    // A build proves nothing about a sign-in: the token is read when a request
    // is made, so a model can be in place with nobody signed in behind it —
    // and the first prompt would be what found out (§5.9.1).
    const name = store.get().model.provider;
    const status =
      deps.settings === undefined
        ? undefined
        : (await deps.providers?.(name).catch(() => undefined))?.find(
            (provider) => provider.name === name,
          );
    if (status !== undefined && !status.ready) {
      say([
        theme.warning(
          `${name} is not ${status.signsIn ? "signed in" : "connected"} — choose how to connect`,
        ),
        theme.dim("/provider opens this list again"),
      ]);
      await openProviders(theme.label("connect a provider"));
    }
  }
  // A resumed conversation is shown with the same formatter `sessions show`
  // uses, so the history reads the same wherever it is printed (§8.1).
  if (deps.session.messages.length > 0) {
    const records = (await deps.store.records(deps.session.id)) ?? [];
    store.update((state) => ({
      transcript: [...state.transcript, ...replay(records, build?.tools)],
    }));
  }
  if (store.get().costMicros === undefined) void refreshTotals(deps.session.id);

  return {
    store,

    submit: submitLine,

    edit(next) {
      typed();
      store.update({ draft: next.draft, cursor: next.cursor, historyIndex: undefined });
      refreshCompletion(next.draft, next.cursor);
    },

    moveOverlay(delta) {
      const overlay = store.get().overlay;
      if (overlay === undefined) return;
      store.update({
        overlay: { ...overlay, index: moveSelection(overlay.rows, overlay.index, delta) },
      });
    },

    acceptOverlay(index) {
      const state = store.get();
      const overlay = state.overlay;
      if (overlay === undefined) return;

      const row = selectedRow(overlay.rows, index ?? overlay.index);
      if (row === undefined) return;

      if (overlay.kind === "sessions") {
        store.update({ overlay: undefined });
        void resumeSession(row.value);
        return;
      }

      if (overlay.kind === "settings") {
        if (row.value === "defaultModel") {
          // The catalog is searched, not listed: this is `/model ` typed by hand.
          // The modal list goes first, or `refreshCompletion` would not open.
          const draft = "/model ";
          store.update({ overlay: undefined, draft, cursor: draft.length, historyIndex: undefined });
          refreshCompletion(draft, draft.length);
          return;
        }
        openSettingValues(row.value);
        return;
      }

      if (overlay.kind === "providers") {
        // The empty value is the "add one" row; a provider never has that name.
        if (row.value === "") {
          openProviderTypes();
          return;
        }
        const name = row.value;
        const provider = listed.find((entry) => entry.name === name);
        connect({ name, signsIn: provider?.signsIn === true }, afterConnect(name));
        return;
      }

      if (overlay.kind === "provider-types") {
        askNewProvider(row.value);
        return;
      }

      if (overlay.kind === "values") {
        void applySetting(overlay.subject ?? "", row.value);
        return;
      }

      if (overlay.span === undefined) return;
      const applied = applyCompletion(state.draft, overlay.span, row.value);
      store.update({ overlay: undefined, ...applied, historyIndex: undefined });
      // `/model ` taken from the menu opens its own search at once.
      if (overlay.kind === "commands") refreshCompletion(applied.draft, applied.cursor);
    },

    acceptOrSubmit() {
      const state = store.get();
      const overlay = state.overlay;
      const row = overlay === undefined ? undefined : selectedRow(overlay.rows, overlay.index);

      if (overlay?.span !== undefined && row !== undefined) {
        const applied = applyCompletion(state.draft, overlay.span, row.value);
        // The model search is a picker: `Enter` takes the row and acts, since
        // its title promises exactly that. `Tab` is the key that only completes.
        if (overlay.kind === "models" || overlay.kind === "efforts") {
          submitLine(applied.draft);
          return;
        }
        // A completion that adds nothing is a line somebody has finished typing.
        if (applied.draft.trim() !== state.draft.trim()) {
          store.update({ overlay: undefined, ...applied, historyIndex: undefined });
          if (overlay.kind === "commands") refreshCompletion(applied.draft, applied.cursor);
          return;
        }
      }

      submitLine(state.draft);
    },

    pickForSession() {
      const overlay = store.get().overlay;
      if (overlay?.kind !== "models") return;
      const row = selectedRow(overlay.rows, overlay.index);
      if (row === undefined) return;
      // The line was a command being written, and this answers it.
      store.update({ overlay: undefined, draft: "", cursor: 0, historyIndex: undefined });
      void useForSession(row.value);
    },

    pickEffortForSession() {
      const overlay = store.get().overlay;
      if (overlay?.kind !== "efforts") return;
      const row = selectedRow(overlay.rows, overlay.index);
      if (row === undefined) return;
      store.update({ overlay: undefined, draft: "", cursor: 0, historyIndex: undefined });
      void effortForSession(row.value);
    },

    typeEntry(value) {
      typed();
      const entry = store.get().entry;
      if (entry === undefined) return;
      store.update({ entry: { ...entry, value, cursor: value.length } });
    },

    acceptEntry() {
      const entry = store.get().entry;
      if (flow === undefined || entry === undefined) return;

      const step = flow.steps[flow.at];
      if (step === undefined) return;
      if (entry.value.trim() === "" && step.optional !== true) return;

      flow.answers[step.field] = entry.value;
      flow.at += 1;

      if (flow.at < flow.steps.length) {
        showStep();
        return;
      }

      // Taken before the flow is cleared, and cleared before `done` runs: the
      // field holding a key must not still be in the state while a promise is
      // in flight, because that is when the frame can be torn down and drawn
      // again (§8.3).
      const { answers, done } = flow;
      endFlow();
      void done(answers);
    },

    cancelEntry() {
      flow?.cancelled?.();
      endFlow();
      say([theme.dim("cancelled — nothing was written")]);
    },

    closeOverlay() {
      // One step back rather than all the way out: a value list was opened from
      // the settings list, and leaving it should land where it came from —
      // otherwise changing two settings means typing the command twice.
      if (store.get().overlay?.kind === "values") {
        void openSettings(settingsSection);
        return;
      }
      store.update({ overlay: undefined });
    },

    repaint() {
      store.update({ suspend: "repaint", viewer: undefined, overlay: undefined });
    },

    copySelection,

    copyText(text) {
      if (text !== "") void copyToClipboard(text);
    },

    openReader,
    runSearch,
    stepSearch,
    dumpTranscript,
    editTranscript,

    closeReader() {
      store.update({ viewer: undefined });
    },

    openSearch() {
      withViewer((viewer) => ({ viewer: { ...viewer, typing: "" } }));
    },

    typeSearch(typing) {
      typed();
      withViewer((viewer) => ({ viewer: { ...viewer, typing } }));
    },

    // The box shuts, the query and its matches stay: `Esc` here means "stop
    // typing", and the one that means "stop reading" is the next one.
    closeSearch() {
      withViewer((viewer) => ({ viewer: { ...viewer, typing: undefined } }));
    },

    cancel() {
      if (abort === undefined) return false;
      const started = !abort.signal.aborted;
      abort.abort();
      // A card left open would hold the tool call, and the abort would be
      // waiting on the very question it is trying to walk away from. Refusing
      // it here is what lets the step end at all — `Esc` cancels the *turn*,
      // and a single call is refused with `n` (§8.3.1).
      (store.get().approval ?? parked?.open)?.resolve({
        decision: "denied",
        reason: "the user cancelled the turn",
      });
      if (started) say([theme.warning("cancelling — finishing the current step")]);
      return started;
    },

    answerApproval(resolution) {
      store.get().approval?.resolve(resolution);
    },

    approveRest() {
      approveEverything = true;
      store.get().approval?.resolve({
        decision: "approved",
        reason: "approved for the rest of this turn",
      });
    },

    approveAlways() {
      const open = store.get().approval;
      if (open === undefined) return;

      const grant = standingGrant(open.request);
      if (grant === undefined) return;

      /*
       * The session first, the answer second, the file last.
       *
       * The order is the feature. Answering releases the loop, so the next call
       * can be judged before the line after it would have run — which is why
       * the override goes in first, and why the file, which is a disk write and
       * therefore slow, goes in after the model is already moving again. A grant
       * that only reached the file would not hold until the next build, and the
       * very next call of the command just permitted would ask again (§8.2.3).
       */
      store.update({
        permissions: {
          ...store.get().permissions,
          ...(grant.setting === undefined
            ? {}
            : { workspaceWrites: grant.setting.value as "allow" }),
          ...(grant.rule === undefined
            ? {}
            : { rules: [...(store.get().permissions.rules ?? []), grant.rule] }),
        },
      });

      open.resolve({ decision: "approved", reason: grant.description });
      say([theme.success(grant.description)]);

      void persistGrant(grant);
    },

    approveAndAuto() {
      // The mode moves first and the answer second, because answering releases
      // the loop: the next call can be judged before the next line of this
      // function would have run.
      store.update({ permission: "auto" });
      store.get().approval?.resolve({
        decision: "approved",
        reason: "approved; the classifier decides from here",
      });
      say([theme.success("permissions → auto")]);
    },

    cycleApprovalMode() {
      const state = store.get();
      const mode = nextApprovalMode(state.permission, state.modes);

      // A session with one reachable mode is `--yolo` or `permissions.mode` in
      // the file, and saying so beats a keystroke that looks broken (§8.3.1).
      if (mode === state.permission) {
        say([theme.dim(`permission mode is fixed at ${mode} in this session`)]);
        return;
      }

      // No rebuild, and that is the point: `buildAgent` was handed a question
      // rather than an answer, so this is the whole of the change and it lands
      // mid-turn (§8.3.1, rule 6). Nothing is written to the transcript: the
      // mode is in the composer's edge, and a key people tap repeatedly would
      // otherwise fill the conversation with its own echo.
      //
      // The mode adds or takes the card's "auto" row, so the cursor follows the
      // answer it was on rather than staying at a row number (§M7.6, point 8).
      const choice = approvalRows(state)[state.approvalChoice]?.value;
      const index = approvalRows({ ...state, permission: mode }).findIndex(
        (row) => row.value === choice,
      );
      store.update({ permission: mode, approvalChoice: Math.max(0, index) });
    },

    requestExit(code) {
      const state = store.get();
      say([
        "",
        theme.dim(
          `session ${state.session.id}${state.costMicros === undefined ? "" : `  ·  ${formatCost(state.costMicros, true)}`}`,
        ),
      ]);
      store.update({ exitCode: code });
    },

    close: async () => {
      unpark();
      await build?.close();
      build = undefined;
    },
  };
}
