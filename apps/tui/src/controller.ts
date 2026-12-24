import {
  APP_NAME,
  addUsage,
  builtinOAuthMethods,
  compactionSpend,
  createConversation,
  formatDuration,
  imageFromBytes,
  imagesNote,
  isAgentError,
  isHostMessage,
  looksLikeImage,
  instructionFilesOf,
  onDemandNames,
  userInputOf,
  type Attachment,
  type UserInput,
  type Agent,
  type AgentEvent,
  type ApprovalHandler,
  type ApprovalResolution,
  type Conversation,
  type ConversationEvent,
  type FileChange,
  type InboxRecord,
  type McpServerStatus,
  type ModelMessage,
  type ReasoningEffort,
  type Session,
  type SessionRecord,
  type SessionRecordInput,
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
  formatImage,
  formatMessage,
  formatInstructions,
  formatOnDemand,
  formatTask,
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
import { applyCompletion, completionAt, fuzzyRank, type CompletionSpan } from "./completion";
import { imageMarker, insert, joinPrompts, pastedPath, takePrompt } from "./composer";
import type {
  ModelOption,
  ProviderStatus,
  SettingChange,
  SignInHandle,
  TuiBuild,
  TuiDeps,
} from "./deps";
import { GLYPHS } from "./glyphs";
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
  onScreen,
  spaced,
  tag,
  type Activity,
  type ActivityKind,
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
 * one session. The rules that keep a chat honest all live in this turn loop,
 * because a front end that breaks one fails silently: the history looks right
 * and the session behaves differently after a restart.
 */

export interface ControllerOptions {
  theme: Theme;
}

/** Quiet in the composer before a card may take the keyboard. */
const APPROVAL_IDLE_MS = 1_000;

/**
 * How a stored conversation is replayed. In every replay the transcript shows
 * what the stream showed: the stream heads the prompt only and drops reasoning
 * unless asked, so a replay that wrote `assistant`, `tool` or `(reasoning)`
 * would read unlike the session that produced it.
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

/** A host's notice, dimmed; the list of tools on demand shrinks to one line, as in `run`. */
function hostLines(message: ModelMessage, theme: Theme): string[] {
  const names = onDemandNames(message);
  if (names !== undefined) return [formatOnDemand(names, theme)];
  const files = instructionFilesOf(message);
  if (files !== undefined) return [formatInstructions(files, theme)];
  return messageBody(message.content)
    .split("\n")
    .map((line) => theme.dim(line));
}

/** Wall-clock, as a prompt wears it: short enough to sit in a margin. */
function clock(at: number): string {
  const time = new Date(at);
  return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
}

/** Which key took a row: `Enter`, `Tab`, or a digit or a click. */
export type AcceptHow = "enter" | "tab" | "pick";

/** What a list says its keys do when it does not say so itself. */
const LIST_KEYS = {
  modal: "↑↓ choose · Enter opens · 1-9 picks · Esc closes",
  menu: "↑↓ choose · Tab completes · Esc dismisses",
} as const;

/**
 * One list over the composer: what it shows, and what its keys do. Each list
 * is described once, where it is opened; the frame and the panel draw the
 * view and know no list by name.
 */
interface ListSpec {
  /** A name for tests; the view carries it, nothing branches on it. */
  kind: string;
  /** A function where the heading changes with what the list follows. */
  title?: string | (() => string);
  /** Asked again on every refresh. */
  rows: () => readonly SelectRow<string>[];
  modal: boolean;
  span?: CompletionSpan;
  keys?: string;
  /** Defaults to `modal`. */
  digits?: boolean;
  accept(row: SelectRow<string>, how: AcceptHow): void;
  /** `Esc`; absent, the list closes. */
  back?(): void;
  /** `Ctrl+<letter>` on the highlighted row. */
  ctrl?: Readonly<Record<string, (row: SelectRow<string>) => void>>;
  /** Starts whatever keeps the rows current; the returned function stops it. */
  follow?(refresh: () => void): () => void;
}

type Drawn = Pick<TuiState, "transcript" | "pending" | "activity">;

/**
 * Where a turn is drawn: the session's own transcript, or that of an agent
 * being watched. The session's goes on growing while an agent is on screen.
 */
interface Pane {
  get(): Drawn;
  set(patch: Partial<Drawn>): void;
  /** The session's own, whose turn also owns the queue and the context meter. */
  main: boolean;
}

const NOTHING_DRAWN: Drawn = { transcript: [], pending: [], activity: undefined };

export interface Controller {
  store: TuiStore;
  /** The session the conversation is on; the one place it is kept. */
  readonly session: Session;
  /** A line from the composer: a prompt, or a command when it opens with `/`. */
  submit(line: string): void;
  /**
   * `Esc`, and the first `Ctrl+C` of a turn: aborts it and refuses an open card.
   * True only when this call started the cancel.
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
  /** `Ctrl+L`: throw the screen away and draw it again (ConPTY). */
  repaint(): void;
  /**
   * The mouse selection, to the clipboard. `false` when it covers nothing, so
   * `Ctrl+C` can go on meaning what it meant.
   */
  copySelection(): boolean;
  /** Any text to the clipboard — the composer's selection goes this way. */
  copyText(text: string): void;
  /** `Ctrl+O`: the transcript reader, which is the alt screen's only way back. */
  openReader(): void;
  closeReader(): void;
  /** An agent's conversation in place of the session's: `Enter` on its row in `/tasks`. */
  watchAgent(id: string): Promise<void>;
  /** `Esc` from it: the session's conversation again, scrolled where it was. */
  closeAgent(): void;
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
  /** `Ctrl+V` and `Alt+V`: the clipboard's image into the draft, as `[Image #N]`. */
  pasteImage(): Promise<void>;
  /**
   * A paste that names one image file, which is how a terminal pastes a
   * dragged file: true when it became an image rather than text.
   */
  pastePath(text: string): Promise<boolean>;
  /** The field outside the composer: one value, typed, then acted on. */
  typeEntry(value: string): void;
  acceptEntry(): void;
  cancelEntry(): void;
  moveOverlay(delta: number): void;
  /**
   * Takes a row of the open list — `index`, or the highlighted one — and does
   * what that list does with it. Without `how`, it is `Tab`, or a pick when an
   * index is given.
   */
  acceptOverlay(index?: number, how?: AcceptHow): void;
  /** `Ctrl+<letter>` over a list. `false` when the list has no use for it. */
  overlayKey(letter: string): boolean;
  /** `Esc`: back where the list came from, or closed. */
  closeOverlay(): void;
  /** The second `Ctrl+C`: the usual way out of a chat, so it exits `0`, as `/exit` does. */
  requestExit(): void;
  close(): Promise<void>;
}

export async function createController(
  deps: TuiDeps,
  options: ControllerOptions,
): Promise<Controller> {
  const { theme } = options;

  const store = createTuiStore({
    transcript: [],
    pending: [],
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
    attachments: [],
    history: [],
    scroll: 0,
    frame: deps.mode,
    ...(deps.frameFallback === undefined ? {} : { frameFallback: deps.frameFallback }),
  });

  let build: TuiBuild | undefined;
  /** What `--model` or `/model` chose, replayed into every later build (`Shift+Tab` too). */
  let modelOverride: string | undefined = deps.model;
  /** What `/effort` chose, the same way; absent is the profile's. */
  let effortOverride: ReasoningEffort | undefined;
  /**
   * Runs told "yes to everything from here on". By run, never one switch: an
   * agent in the background asks while no turn is running, and a blanket yes
   * given then would cover every later call of every agent. A run ends with
   * its turn, so the grant cannot become `--yolo` by accident.
   */
  const approvedRuns = new Set<string>();
  const runOf = (context: { sessionId: string; runId: string }): string =>
    `${context.sessionId}\n${context.runId}`;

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
   * instead, with a line saying why.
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
      // Every card opens on its least committing row: a cursor carried over
      // could land on the row that also changes the mode.
      approvalChoice: 0,
      // The card is the more committing question; a menu or the reader under
      // it would take the same arrows.
      overlay: undefined,
      viewer: undefined,
    });
  };

  /**
   * The person at the keyboard, as an `ApprovalHandler`: the same seam as
   * `terminalApproval` in the CLI. It parks a promise in the state for the card
   * to resolve. The chain is not decided here: the CLI composes the classifier
   * in front of it.
   */
  const human: ApprovalHandler = (request, context) => {
    const run = runOf(context);
    if (approvedRuns.has(run)) {
      return Promise.resolve<ApprovalResolution>({
        decision: "approved",
        reason: "approved for the rest of this turn",
      });
    }

    // An agent's calls carry its session's id, which is how the card knows who asks.
    const asking = runtime?.subagents?.list().find((agent) => agent.sessionId === context.sessionId);

    return new Promise<ApprovalResolution>((resolve) => {
      const open: OpenApproval = {
        request,
        run,
        ...(asking === undefined ? {} : { agent: `${asking.agent} · ${asking.description}` }),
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
   * A new agent against the same workspace, then the old one closed. A `/model`
   * naming something the registry cannot resolve throws, and closing first
   * would leave the application with no agent and a live conversation.
   */
  const rebuild = async (overrides: { session?: Session } = {}): Promise<void> => {
    const session = overrides.session ?? chat.session;
    const next = await deps.buildAgent({
      session,
      // A getter, read when each call is judged: `Shift+Tab` changes it
      // mid-turn without a rebuild, which would close the tool registry in use.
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
    // The same session keeps its conversation, and its tasks, under the new
    // agent. Another session gets its own; the old one's tasks stop first.
    if (chat.session.id === session.id) {
      chat.use(next.agent);
    } else {
      await closeChat();
      chat = openChat(session, next.agent);
    }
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
   * carries on with the model and effort it last ran on. One that can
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

  /** What the open list does. The store holds only what it shows, which a frame switch must keep. */
  let list: ListSpec | undefined;
  let unfollow: (() => void) | undefined;

  const endList = (): void => {
    unfollow?.();
    unfollow = undefined;
    list = undefined;
  };

  const titleOf = (spec: ListSpec): string | undefined =>
    typeof spec.title === "function" ? spec.title() : spec.title;

  /** The open list asked again, with the cursor kept where it still lands. */
  const refreshList = (): void => {
    const overlay = store.get().overlay;
    if (list === undefined || overlay === undefined) return;
    const rows = list.rows();
    store.update({
      overlay: {
        ...overlay,
        title: titleOf(list),
        rows,
        index: Math.max(0, Math.min(overlay.index, rows.length - 1)),
      },
    });
  };

  const openList = (spec: ListSpec): void => {
    endList();
    list = spec;
    const title = titleOf(spec);
    store.update({
      overlay: {
        kind: spec.kind,
        ...(title === undefined ? {} : { title }),
        rows: spec.rows(),
        index: 0,
        modal: spec.modal,
        ...(spec.span === undefined ? {} : { span: spec.span }),
        keys: spec.keys ?? (spec.modal ? LIST_KEYS.modal : LIST_KEYS.menu),
        digits: spec.digits ?? spec.modal,
      },
    });
    unfollow = spec.follow?.(() => {
      if (list === spec) refreshList();
    });
  };

  // Any writer of `overlay: undefined` closes a list, and this stops what it
  // followed; a list taking its place goes through `openList`, which does.
  store.subscribe(() => {
    if (list !== undefined && store.get().overlay === undefined) endList();
  });

  /**
   * A prompt as the frame shows it: a marker, the words in bold, and a blank
   * row either side that the band paints with them.
   */
  const promptBlock = (prompt: UserInput, at?: number | undefined): TranscriptLine[] => {
    const marker = `${GLYPHS.prompt} `;
    const rows = prompt.text.split("\n").map((row, index) => {
      const lead = index === 0 ? marker : "  ";
      // The marker and the indent are how the block looks, not what was asked,
      // so a selection starts after them.
      return { text: theme.bold(`${lead}${row}`), lead: lead.length };
    });
    const images = prompt.attachments.map((image, index) => ({
      text: `  ${formatImage(image, index + 1, theme)}`,
      lead: 2,
    }));

    return [{ text: "" }, ...rows, ...images, { text: "" }].map((line, index) => ({
      ...line,
      role: "user" as const,
      ...(index === 1 && at !== undefined ? { right: theme.dim(clock(at)) } : {}),
    }));
  };

  const mainPane: Pane = { get: () => store.get(), set: (patch) => store.update(patch), main: true };

  /** Writes land only while this agent is the one on screen; afterwards they go nowhere. */
  const agentPane = (id: string): Pane => ({
    get: () => {
      const view = store.get().agentView;
      return view?.id === id ? view : NOTHING_DRAWN;
    },
    set: (patch) =>
      store.update((state) => {
        const view = state.agentView;
        if (view?.id !== id) return {};
        // A new view object notifies even when nothing in it changed.
        const same = Object.entries(patch).every(([key, value]) => Object.is(view[key as keyof Drawn], value));
        return same ? {} : { agentView: { ...view, ...patch } };
      }),
    main: false,
  });

  /**
   * The model's words as the frame shows them: a dot on the first line of a
   * block, the rest indented under it. The marks are not selectable. A table
   * becomes a line per row, which the frame fits when it draws.
   */
  const proseRows = (lines: readonly MarkdownLine[], opensBlock: boolean): TranscriptLine[] =>
    lines
      .flatMap((line) =>
        typeof line === "string"
          ? [{ text: line }]
          : line.rows.map((text, row) => ({ text, table: { block: line, row } })),
      )
      .map(({ text, ...table }, index) => {
        const lead = index === 0 && opensBlock ? `${GLYPHS.message} ` : "  ";
        return { text: `${lead}${text}`, role: "assistant" as const, lead: lead.length, ...table };
      });

  /**
   * Tool lines with the same dot on every call. A call starts at the margin and
   * what came back arrives indented under it, so only the call needs marking.
   */
  const toolRows = (lines: readonly string[]): TranscriptLine[] => {
    const mark = `${GLYPHS.message} `;
    return lines.map((text) =>
      /^\S/.test(stripAnsi(text))
        ? { text: `${mark}${text}`, role: "tool" as const, lead: mark.length }
        : { text, role: "tool" as const },
    );
  };

  /** Settled tool lines, spaced by the rule everything else is. */
  const sayTools = (lines: readonly string[], pane: Pane = mainPane): void => {
    if (lines.length === 0) return;
    const transcript = pane.get().transcript;
    const added = spaced(transcript[transcript.length - 1], toolRows(lines));
    pane.set({ transcript: [...transcript, ...added] });
  };

  /**
   * One write to the clipboard, and the hint that says how it went.
   *
   * The hint also names the key that gives the drag back to the terminal: the
   * in-app selection is the default, and the other one has to be findable
   * without reading a manual.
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

    const shown = onScreen(state);
    const text = selectedText([...shown.transcript, ...shown.pending], range);
    if (text.trim() === "") return false;

    void copyToClipboard(text);
    return true;
  };

  /**
   * `/copy` — the last answer as the model wrote it, not as it is drawn.
   *
   * The source rather than the screen: a code block pasted into an editor
   * should come with its fences and its indentation, and the rendered form has
   * neither.
   */
  const copyLastAnswer = (): void => {
    const { messages } = chat.session;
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
   * turn ended with live in records of their own.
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

    // Each answer goes under its call, with no blank line between steps. The
    // log keeps answers in their own message, which the model's API requires.
    const flush = (): void => {
      for (const message of pairToolResults(steps)) {
        for (const run of partRuns(message)) {
          const options = {
            theme,
            ...REPLAY,
            changes,
            verdicts,
            branch: GLYPHS.branch,
            ...(tools === undefined ? {} : { tools }),
          };
          if (run.role === "assistant") {
            // Tables stay tables, fitted when drawn, as they were live.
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
          // A notice the host wrote is not a prompt, and is not drawn as one.
          if (isHostMessage(record.message)) {
            flush();
            push(tag(hostLines(record.message, theme), "tool"));
            break;
          }
          flush();
          usage = {};
          push([
            ...promptBlock(userInputOf(record.message), record.ts),
            ...tag([""], "system"),
          ]);
          break;
        case "usage":
          usage = addUsage(usage, record.usage);
          break;
        case "task": {
          // The line the live turn drew; a start has none.
          const line = formatTask(record, theme);
          if (line !== undefined) {
            flush();
            push(tag([line], "tool"));
          }
          break;
        }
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
                ? formatFinish(record.reason, usage, theme, record.durationMs)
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
   * turn. It reports both ways: the file it wrote, or why it could not. A failed
   * save affects only the next session, but unreported it would pass for saved.
   */
  const persistGrant = async (grant: StandingGrant): Promise<void> => {
    const settings = deps.settings;
    if (settings === undefined) {
      say([theme.dim("this session only — there is nowhere to write it down")]);
      return;
    }

    try {
      // The project's personal file: a rule is a fact about this repository.
      // Outside a project the host writes the user's file and says which one.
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

  /** The wait for a summary, in the live tail rather than the transcript. */
  const showCompacting = (on: boolean, pane: Pane = mainPane): void => {
    const transcript = pane.get().transcript;
    pane.set({
      pending: on
        ? spaced(transcript[transcript.length - 1], tag([theme.dim("compacting the conversation…")], "tool"))
        : [],
    });
  };

  /**
   * Session totals, read back from the store rather than accumulated here.
   * `list()` answers from the head and tail of the log, so this costs a small
   * read per turn. A failed listing leaves the number stale; it ends no turn.
   */
  const refreshTotals = async (id: string): Promise<void> => {
    try {
      const summary = (await deps.store.list()).find((entry) => entry.id === id);
      // A name for the first turn can land after `/new`: not this session's then.
      if (summary === undefined || chat.session.id !== id) return;
      store.update({ costMicros: summary.costMicros, title: summary.title });
    } catch {
      /* the totals are decoration; the conversation is not */
    }
  };

  // Written through the conversation it names, so it queues behind that
  // conversation's own writes — also after `/new` has closed it.
  const titleSession = async (conversation: Conversation): Promise<void> => {
    if (deps.titleRecords === undefined || build === undefined) return;
    const { session } = conversation;
    try {
      const records = await deps.titleRecords({
        session,
        messages: session.messages,
        inheritFrom: build.modelRef,
      });
      if (records.length === 0) return;
      await conversation.append(records);
    } catch {
      /* a session that ends up named after its first line is not a failure */
    }
  };

  /** The turn being drawn. Its streams live from `turn-start` to the turn's end. */
  interface TurnView {
    handle(event: AgentEvent): void;
    finish(): void;
  }

  const openView = (active: TuiBuild, pane: Pane = mainPane): TurnView => {
    /** Lines added to this view's transcript, as `say` adds them to the session's. */
    const write = (lines: readonly string[], role: TranscriptRole = "system"): void => {
      if (lines.length === 0) return;
      const transcript = pane.get().transcript;
      pane.set({ transcript: [...transcript, ...spaced(transcript[transcript.length - 1], tag(lines, role))] });
    };

    /**
     * Settled blocks go to the transcript as the CLI writes them. The block in
     * progress is redrawn as each of its lines finishes.
     */
    // No width: the frame wraps logical lines at paint time. A width given here
    // would be baked into the line, so a resize could not re-wrap it. Tables
    // cannot be wrapped and come as blocks to be fitted.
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
    // well would say all of it twice.
    const format: FormatOptions = {
      approvalsPromptedElsewhere: true,
      tools: active.tools,
      branch: GLYPHS.branch,
      ...(deps.hint === undefined ? {} : { hint: deps.hint }),
    };
    const toolStream = createToolStream({ ...format, theme });
    /** The queue as it was last drawn, so an unchanged one buys no frame. */
    let queued: readonly string[] = [];
    /** Calls between their `tool-start` and their result, for the activity line. */
    const running = new Map<string, string>();

    // Compared by value: a stream of deltas in one state must not buy a frame each.
    const doing = (kind: ActivityKind, tools: readonly string[] = []): void => {
      const now = pane.get().activity;
      if (now === undefined) return;
      if (now.kind === kind && now.tools.join("\n") === tools.join("\n")) return;
      pane.set({ activity: { since: now.since, kind, tools } });
    };

    /** What the line over the composer says. Every step fades it until the model answers. */
    const track = (event: AgentEvent): void => {
      switch (event.type) {
        case "step-start":
        case "compaction":
        case "compaction-failed":
          doing("waiting");
          return;
        case "response-start":
        case "reasoning-end":
          doing("working");
          return;
        case "reasoning-start":
        case "reasoning-delta":
          doing("thinking");
          return;
        case "text-delta":
          doing("writing");
          return;
        case "tool-input-start":
          doing("preparing", [event.toolName]);
          return;
        case "tool-start":
          running.set(event.toolCallId, event.toolName);
          doing("running", [...running.values()]);
          return;
        case "tool-result":
        case "tool-error":
          running.delete(event.toolCallId);
          if (running.size > 0) doing("running", [...running.values()]);
          return;
        case "compaction-start":
          doing("compacting");
          return;
        default:
          return;
      }
    };

    const flushInline = (): void => {
      if (inline === "") return;
      write(inline.split("\n"), "tool");
      inline = "";
    };

    const flushProse = (): void => {
      if (!proseOpen) return;
      const rest = prose.flush();
      proseOpen = false;
      shownTail = undefined;
      shownWaiting = false;
      queued = [];
      const transcript = pane.get().transcript;
      const added = proseAfter(transcript[transcript.length - 1], rest);
      proseMarked = false;
      pane.set({ transcript: [...transcript, ...added], pending: [] });
    };

    /** Calls still waiting their turn, in the live tail rather than the transcript. */
    const showQueue = (open: readonly string[]): void => {
      if (open.length === queued.length && open.every((line, at) => line === queued[at])) return;
      queued = [...open];
      const transcript = pane.get().transcript;
      pane.set({ pending: spaced(transcript[transcript.length - 1], toolRows(queued)) });
    };

    /** Whatever the queue is still holding when a turn ends some other way. */
    const flushTools = (): void => {
      const abandoned = toolStream.flush();
      queued = [];
      sayTools(abandoned, pane);
    };

    /** What entered the turn from outside: a line typed during it, a task ending. */
    const delivered = (record: InboxRecord): void => {
      if (record.type === "task") {
        const line = formatTask(record, theme);
        if (line !== undefined) write([line], "tool");
        return;
      }
      if (isHostMessage(record.message)) {
        write(hostLines(record.message, theme), "tool");
        return;
      }
      const prompt = userInputOf(record.message);
      // An agent's prompts come from the session's agent, never from the queue.
      if (!pane.main) {
        const transcript = pane.get().transcript;
        pane.set({ transcript: [...transcript, ...promptBlock(prompt, Date.now()), ...tag([""], "system")] });
        return;
      }
      // The line leaves the waiting list as it enters the conversation.
      store.update((state) => {
        const at = state.queue.findIndex((queued) => queued.text === prompt.text);
        return {
          queue: at === -1 ? state.queue : [...state.queue.slice(0, at), ...state.queue.slice(at + 1)],
          transcript: [...state.transcript, ...promptBlock(prompt, Date.now()), ...tag([""], "system")],
        };
      });
    };

    const handle = (event: AgentEvent): void => {
      // The journal's copy of what other events already drew.
      if (event.type === "record") return;
      track(event);
      if (event.type === "text-delta") {
        proseOpen = true;
        const settled = prose.push(event.text);
        // Line by line, not token by token: most deltas land mid-line
        // and leave the tail as it was, so they cost no update and no frame.
        const tail = prose.pending();
        // Nothing of the block on screen yet, so a mark that more is coming.
        const waiting = tail.length === 0 && prose.holding();
        if (settled.length === 0 && tail === shownTail && waiting === shownWaiting) return;
        shownTail = tail;
        shownWaiting = waiting;
        const before = pane.get().transcript;
        const added = proseAfter(before[before.length - 1], settled);
        if (added.length > 0) proseMarked = true;
        const transcript = added.length === 0 ? before : [...before, ...added];
        const live = waiting ? [theme.dim("…")] : tail;
        pane.set({ transcript, pending: proseAfter(transcript[transcript.length - 1], live) });
        return;
      }

      // Anything that is not prose is structure, so the paragraph in hand is
      // finished whether or not a blank line arrived to say so.
      flushProse();

      if (event.type === "delivery") {
        flushInline();
        delivered(event.record);
        return;
      }

      // One remembered number, never a sum: the window holds this
      // conversation, not every request the session ever made.
      if (event.type === "step-finish" && pane.main) {
        store.update({ lastInputTokens: event.stepUsage.inputTokens });
      }

      // Tens of silent seconds read as a hang, and a hang gets Esc.
      if (event.type === "compaction-start") {
        showCompacting(true, pane);
        return;
      }
      if (event.type === "compaction" || event.type === "compaction-failed") {
        showCompacting(false, pane);
      }

      /**
       * The loop announces a step's calls before running any of them. Settled
       * calls go to the transcript; queued ones are redrawn in the live tail.
       */
      const tools = toolStream.push(event);
      if (tools.committed.length > 0) {
        flushInline();
        sayTools(tools.committed, pane);
      }
      showQueue(tools.open);
      if (!tools.passthrough) return;

      const rendered = formatEvent(event, theme, format);
      if (rendered.inline !== undefined) inline += rendered.inline;
      if (rendered.lines !== undefined && rendered.lines.length > 0) {
        flushInline();
        write(rendered.lines, "tool");
      }
      // A sign-in that ended while we were running: the fix is one command away.
      if (
        pane.main &&
        event.type === "error" &&
        event.error.code === "config/not-signed-in" &&
        deps.signIn !== undefined
      ) {
        say([theme.dim("/provider signs in from here")]);
      }
    };

    return {
      handle,
      finish: () => {
        flushTools();
        flushInline();
        flushProse();
      },
    };
  };

  /** The conversation on the current session; it has no agent until there is a model to run it. */
  let chat: Conversation;
  let runtime: ReturnType<NonNullable<TuiDeps["runtime"]>> | undefined;
  let leaveChat: (() => void) | undefined;
  let view: TurnView | undefined;
  /** Asked when a turn starts: after it there is a user message either way. */
  let firstTurn = false;

  const beginTurn = (prompt: UserInput | undefined): void => {
    const active = build;
    if (active === undefined) return;
    firstTurn = chat.session.messages.length === 0;
    view = openView(active);
    // A run the inbox started has no prompt; what woke it is drawn as it is delivered.
    store.update((state) => ({
      status: "running",
      activity: { since: Date.now(), kind: "waiting", tools: [] },
      hint: undefined,
      transcript:
        prompt === undefined
          ? state.transcript
          : [...state.transcript, ...promptBlock(prompt, Date.now()), ...tag([""], "system")],
    }));
  };

  const endTurn = (): void => {
    view?.finish();
    view = undefined;
    // A card left open would hold a promise nobody is going to answer, and
    // the next turn would deadlock on a question already off the screen.
    (store.get().approval ?? parked?.open)?.resolve({
      decision: "denied",
      reason: "the turn ended before this was answered",
    });
    store.update({ status: "idle", activity: undefined, pending: [], approvalChoice: 0 });
  };

  const afterTurn = async (): Promise<void> => {
    const conversation = chat;
    const { id } = conversation.session;
    if (firstTurn) {
      firstTurn = false;
      // Not awaited: a name is worth a model call, never a wait. The totals
      // are refreshed again when it lands, because that call costs money too.
      void titleSession(conversation).then(() => refreshTotals(id));
    }
    await refreshTotals(id);
  };

  const onChatEvent = (event: ConversationEvent): void => {
    switch (event.type) {
      case "turn-start":
        beginTurn(event.prompt);
        return;
      case "turn-end":
        endTurn();
        void afterTurn();
        return;
      case "turn-error": {
        endTurn();
        const advice = deps.hint?.(event.error);
        const what =
          event.error.code === "unknown" ? event.error.message : `${event.error.code}: ${event.error.message}`;
        fail(`${what}${advice === undefined ? "" : ` ${advice}`}`);
        return;
      }
      default:
        view?.handle(event);
    }
  };

  /** One conversation per session, with the inbox its tasks write to. */
  const openChat = (session: Session, agent?: Agent): Conversation => {
    runtime = deps.runtime?.(session);
    const next = createConversation({
      ...(agent === undefined ? {} : { agent }),
      session,
      store: deps.store,
      ...(runtime === undefined ? {} : { inbox: runtime.inbox }),
    });
    const offEvents = next.subscribe(onChatEvent);
    // A late message can start another turn of the same task. Warn once until that task ends.
    const warned = new Set<string>();
    const refreshTasks = (): void => {
      let running = 0;
      for (const task of runtime?.tasks.list() ?? []) {
        if (task.status === "running") running++;
        else warned.delete(task.id);
      }
      if ((store.get().tasksRunning ?? 0) !== running) store.update({ tasksRunning: running });
    };
    const offTasks = runtime?.tasks.subscribe(refreshTasks);
    const offAgents = runtime?.subagents?.subscribe(({ agentId, event }) => {
      if (event.type === "compaction-failed" && event.error.code === "compaction/unknown-window") {
        if (warned.has(agentId)) return;
        warned.add(agentId);
        say([theme.warning(`⚠ ${agentId} · compaction unavailable · unknown context window`)]);
      } else if ((event.type === "turn-end" || event.type === "turn-error") && warned.has(agentId)) {
        // A foreground call never enters the task list.
        if (!runtime?.tasks.list().some((task) => task.id === agentId && task.status === "running")) {
          warned.delete(agentId);
        }
      }
    });
    leaveChat = () => {
      offEvents();
      offTasks?.();
      offAgents?.();
    };
    refreshTasks();
    return next;
  };

  /**
   * Stops the session's tasks and writes what they left: on `/new`, `/resume`
   * and the way out. The caller opens the next conversation.
   */
  const closeChat = async (): Promise<void> => {
    // The agents go with the session, so does the one on screen.
    closeAgent();
    runtime?.tasks.close();
    await chat.close();
    leaveChat?.();
    runtime = undefined;
    leaveChat = undefined;
    store.update({ tasksRunning: undefined, queue: [] });
  };

  const taskRows = (): SelectRow<string>[] =>
    (runtime?.tasks.list() ?? []).map((task) => ({
      value: task.id,
      label: task.label,
      // An ended task says how long it ran, not how long ago it started.
      hint: theme.dim(
        task.endedAt === undefined
          ? `${formatDuration(Date.now() - task.startedAt)} · ${task.status}`
          : `ran ${formatDuration(task.endedAt - task.startedAt)} · ${task.status}`,
      ),
    }));

  /** What stops an agent's live conversation from reaching the frame. */
  let watching: (() => void) | undefined;

  /** `Esc` from an agent's conversation: the session's own comes back where it was. */
  const closeAgent = (): void => {
    watching?.();
    watching = undefined;
    const view = store.get().agentView;
    if (view === undefined) return;
    store.update({
      agentView: undefined,
      scroll: view.mainScroll,
      selection: undefined,
      viewer: undefined,
      reveal: undefined,
    });
  };

  /**
   * An agent's conversation in the frame: its log as `/resume` draws one, then
   * its events as they come. The session's own turn goes on underneath.
   */
  const watchAgent = async (id: string): Promise<void> => {
    if (store.get().frame !== "fullscreen") {
      say([theme.dim("the classic frame cannot show an agent's conversation — /tui fullscreen")]);
      return;
    }
    const subagents = runtime?.subagents;
    const agent = subagents?.list().find((candidate) => candidate.id === id);
    if (subagents === undefined || agent === undefined || build === undefined) {
      say([theme.dim(`no agent ${id} in this session`)]);
      return;
    }
    const active = build;

    let turn: TurnView | undefined;
    // Events that came during a read, handled once it is drawn.
    let reading: ConversationEvent[] | undefined = [];
    // Records written that the screen does not show yet.
    let behind = false;
    let written = false;
    let closed = false;
    const off = subagents.subscribe(({ agentId, event }) => {
      if (agentId === id) see(event);
    });

    // A record is announced once it is written, so one announced during the
    // read may be missing from it, and is certainly in the log by now.
    const readLog = async (): Promise<SessionRecord[]> => {
      let records: SessionRecord[] | null = null;
      for (let read = 0; read < 5; read += 1) {
        written = false;
        records = await deps.store.records(agent.sessionId);
        if (!written) break;
      }
      return records ?? [];
    };

    let records: SessionRecord[];
    try {
      records = await readLog();
    } catch (error) {
      off();
      say([theme.warning(`could not read agent ${id}'s log — ${problem(error)}`)]);
      return;
    }

    closeAgent();
    const working = subagents.list().find((candidate) => candidate.id === id)?.working === true;
    const opened = (): Activity => ({ since: Date.now(), kind: "working", tools: [] });
    store.update((state) => ({
      agentView: {
        id,
        label: `${agent.agent} · ${agent.description}`,
        transcript: replay(records, active.tools),
        pending: [],
        activity: working ? opened() : undefined,
        mainScroll: state.scroll,
      },
      scroll: 0,
      overlay: undefined,
      selection: undefined,
      viewer: undefined,
      hint: undefined,
    }));

    const pane = agentPane(id);
    const ended = (event: ConversationEvent): void => {
      // A failed turn's `finish` record already drew its error.
      if (event.type === "turn-error" && !behind) {
        const transcript = pane.get().transcript;
        const line = tag([formatError(event.error, theme, deps.hint)], "error");
        pane.set({ transcript: [...transcript, ...spaced(transcript[transcript.length - 1], line)] });
      }
      pane.set({ activity: undefined, pending: [] });
    };

    /** The log drawn again, with what was written since; then `next`, then what came meanwhile. */
    const catchUp = (next: () => void): void => {
      reading = [];
      readLog().then(
        (records) => {
          const queued = reading ?? [];
          reading = undefined;
          if (closed) return;
          pane.set({ transcript: replay(records, active.tools) });
          next();
          behind = false;
          for (const event of queued) see(event);
        },
        (error: unknown) => {
          reading = undefined;
          if (!closed) say([theme.warning(`could not read agent ${id}'s log — ${problem(error)}`)]);
        },
      );
    };

    function see(event: ConversationEvent): void {
      if (reading !== undefined) {
        if (event.type === "record") written = true;
        reading.push(event);
        return;
      }
      switch (event.type) {
        case "turn-start":
          turn = openView(active, pane);
          behind = false;
          pane.set({ activity: { since: Date.now(), kind: "waiting", tools: [] } });
          return;
        case "turn-end":
        case "turn-error":
          turn?.finish();
          if (turn === undefined && behind) {
            catchUp(() => ended(event));
            return;
          }
          turn = undefined;
          ended(event);
          return;
        default:
          if (turn === undefined) {
            // Opened mid-step: what the step streamed so far is gone, but its
            // records are written when it ends, and drawn from the log then.
            if (event.type === "record") behind = true;
            if (event.type !== "step-start") return;
            const open = (): void => {
              turn = openView(active, pane);
              if (pane.get().activity === undefined) pane.set({ activity: opened() });
              turn.handle(event);
            };
            if (behind) catchUp(open);
            else open();
            return;
          }
          turn.handle(event);
      }
    }

    const queued = reading;
    reading = undefined;
    for (const event of queued) see(event);
    watching = () => {
      closed = true;
      off();
    };
  };

  /** `/tasks`: what runs in the background; `Enter` opens an agent, `Ctrl+X` stops a task. */
  const openTasks = (): void => {
    if (taskRows().length === 0) {
      say([theme.dim("no background tasks")]);
      return;
    }
    openList({
      kind: "tasks",
      title: "background tasks",
      rows: taskRows,
      modal: true,
      // Its rows carry no numbers to pick them by.
      digits: false,
      keys: "↑↓ choose · Enter opens an agent · Ctrl+X stops · Esc closes",
      accept: (row) => {
        // An agent's task id is the agent's.
        if (runtime?.subagents?.list().some((agent) => agent.id === row.value) === true) {
          void watchAgent(row.value);
          return;
        }
        say([theme.dim(`task ${row.value} is not an agent, so it has no conversation — Ctrl+X stops it`)]);
      },
      ctrl: {
        x: (row) => {
          if (runtime?.tasks.stop(row.value, "user") === true) say([theme.dim(`stopped task ${row.value}`)]);
          // The panel stays open, so the row shows what became of the task.
          refreshList();
        },
      },
      // The rows tick, and follow the list when a task ends.
      follow: (refresh) => {
        const ticker = setInterval(refresh, 1_000);
        ticker.unref?.();
        const off = runtime?.tasks.subscribe(refresh);
        return () => {
          clearInterval(ticker);
          off?.();
        };
      },
    });
  };

  const mcpState = (server: McpServerStatus): string => {
    switch (server.state) {
      case "connected":
        return `${String(server.tools)} tool${server.tools === 1 ? "" : "s"}`;
      case "connecting":
        return "connecting…";
      case "disabled":
        return "off";
      case "needs-sign-in":
        return "needs a sign-in";
      case "failed":
        return `failed: ${server.error?.split("\n")[0] ?? "no reason given"}`;
    }
  };

  const mcpRows = (): SelectRow<string>[] =>
    (deps.mcp?.status() ?? []).map((server) => ({
      value: server.name,
      label: server.name,
      hint:
        server.state === "failed" || server.state === "needs-sign-in"
          ? theme.warning(mcpState(server))
          : theme.dim(mcpState(server)),
    }));

  const mcpServerRows = (name: string): SelectRow<string>[] => {
    const server = deps.mcp?.status().find((candidate) => candidate.name === name);
    if (server === undefined) return [];
    const off = server.state === "disabled";
    return [
      ...(server.state === "needs-sign-in" ? [{ value: "sign-in", label: "sign in" }] : []),
      ...(off ? [] : [{ value: "reconnect", label: "reconnect" }]),
      ...(server.state === "connected" && server.tools > 0 ? [{ value: "tools", label: "list its tools" }] : []),
      ...(server.state === "failed" ? [{ value: "error", label: "show the whole error" }] : []),
      off ? { value: "on", label: "turn it on" } : { value: "off", label: "turn it off here" },
    ];
  };

  /** `/mcp`: each server and how it is doing; `Enter` for what can be done about one. */
  const openMcp = (): void => {
    const mcp = deps.mcp;
    if (mcp === undefined || mcpRows().length === 0) {
      say([theme.dim(`no MCP servers — add one with "${APP_NAME} mcp add <name> -- <command>"`)]);
      store.update({ overlay: undefined });
      return;
    }
    openList({
      kind: "mcp",
      title: "MCP servers",
      rows: mcpRows,
      modal: true,
      keys: "↑↓ choose · Enter shows what to do · Esc closes",
      accept: (row) => openMcpServer(row.value),
      follow: (refresh) => mcp.subscribe(refresh),
    });
  };

  const openMcpServer = (name: string): void => {
    const mcp = deps.mcp;
    const server = (): McpServerStatus | undefined =>
      mcp?.status().find((candidate) => candidate.name === name);
    if (mcp === undefined || server() === undefined) return;
    openList({
      kind: "mcp-server",
      title: () => {
        const now = server();
        return now === undefined ? name : `${name} · ${mcpState(now)}`;
      },
      rows: () => mcpServerRows(name),
      modal: true,
      // Every row acts at once: a digit would reconnect or switch off a server.
      digits: false,
      keys: "↑↓ choose · Enter does it · Esc goes back",
      accept: (row) => void mcpAction(name, row.value),
      back: openMcp,
      follow: (refresh) => mcp.subscribe(refresh),
    });
  };

  const mcpAction = async (name: string, action: string): Promise<void> => {
    const mcp = deps.mcp;
    if (mcp === undefined) return;
    try {
      switch (action) {
        case "sign-in": {
          const start = mcp.signIn?.bind(mcp);
          await signInTo(name, start === undefined ? undefined : () => start(name), `${APP_NAME} mcp login ${name}`, () => {});
          return;
        }
        case "reconnect":
          openMcp();
          await mcp.reconnect(name);
          return;
        case "tools": {
          store.update({ overlay: undefined });
          const names = await mcp.tools(name);
          say([theme.label(`${name} — reached through search_tools and call_tool`), ...names.map((tool) => `  ${tool}`)]);
          return;
        }
        case "error": {
          store.update({ overlay: undefined });
          const error = mcp.status().find((server) => server.name === name)?.error ?? "no reason given";
          say([theme.label(name), ...error.split("\n").map((line) => `  ${line}`)]);
          return;
        }
        case "off":
        case "on": {
          const file = await mcp.setEnabled(name, action === "on");
          say([theme.dim(`${name} turned ${action} in ${file}`)]);
          openMcp();
          return;
        }
      }
    } catch (error) {
      say([theme.warning(error instanceof Error ? error.message : String(error))]);
    }
  };

  // After everything its listeners call exists.
  chat = openChat(deps.session);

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
   * the catalog shapes menus and never refuses — but it is said.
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
   * and a second try.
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
   * user's own file, never the project's. `undefined` takes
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

  /** The switch alone: this session, remembered in its log and taken up on resume. */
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
        queue: [],
        costMicros: undefined,
        title: undefined,
        lastInputTokens: undefined,
      });
      // The transcript is not cleared: in the classic frame it is the
      // terminal's own scrollback, and printed lines cannot be taken back.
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
   * now. It goes through the compactor's own `compactNow`, so the tail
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
    const agent = build?.agent;
    if (agent === undefined || agent.model.contextLimit === undefined) {
      say([theme.dim("compaction is off: no context window is known for this model")]);
      return;
    }

    const state = store.get();
    const { session } = chat;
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
            cacheKey: session.id,
            model: agent.model,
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

      // Through the conversation, so the history it continues from is the one
      // the log replays: the record is folded, not the compactor's messages.
      const records: SessionRecordInput[] = [
        {
          type: "compaction",
          summary: result.summary,
          keptMessages: result.keptMessages,
          droppedMessages: result.droppedMessages,
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
        },
        { type: "usage", usage: result.usage },
      ];
      await chat.append(records);
      store.update({ lastInputTokens: result.tokensAfter });
      say([
        theme.dim(
          `compacted ${String(result.droppedMessages)} messages, ${String(result.tokensBefore)} → ${String(result.tokensAfter)} tokens`,
        ),
      ]);
      await refreshTotals(session.id);
    } catch (error) {
      // A summary refused for being cut off was still paid for.
      const spent = compactionSpend(error);
      fail(problem(error));
      if (spent !== undefined) {
        try {
          await chat.append([{ type: "usage", usage: spent }]);
          await refreshTotals(session.id);
        } catch (writeError) {
          fail(problem(writeError));
        }
      }
    }
  };

  /**
   * `/tui` — say which frame is drawing, or ask for the other one.
   *
   * With no argument it answers rather than toggling: when the fullscreen frame
   * failed to start, the fallback is silent, so asking is how to find out.
   *
   * Session-scoped, like `/model`: the file is written only when somebody says
   * so, and then with the file named on screen.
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

    // The fallback note is cleared: it explains a frame the user overruled,
    // and keeping it would make `/tui` blame a failure for a chosen mode.
    store.update({ frameRequest: wanted, frameFallback: undefined, viewer: undefined });
  };

  /**
   * `Ctrl+O` — the transcript reader.
   *
   * Only the fullscreen frame has anything to read with. The classic one is
   * the terminal's scrollback, so there it says so rather than drawing a second
   * copy of the conversation underneath the first.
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
   * `O(the whole conversation)` per keystroke, the cost the wrap cache exists
   * to avoid paying twice.
   */
  const runSearch = (): void => {
    const state = store.get();
    const viewer = state.viewer;
    if (viewer === undefined || viewer.typing === undefined) return;

    const query = viewer.typing;
    const matches = findMatches(onScreen(state).transcript, query);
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
   * it to another program. `startTui` performs them with the tree down.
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
   * Title first: a panel is narrow and truncates from the right, so the column
   * that identifies the session to a person has to be the one that survives.
   */
  const openSessionPicker = async (): Promise<void> => {
    if (busy("/resume")) return;

    try {
      const summaries = await deps.store.list();
      const rows: SelectRow<string>[] = summaries
        .filter((summary) => summary.id !== chat.session.id)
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

      openList({
        kind: "sessions",
        title: theme.label(`sessions in ${deps.cwd}`),
        rows: () => rows,
        modal: true,
        accept: (row) => {
          store.update({ overlay: undefined });
          void resumeSession(row.value);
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

    const wanted = settingsIn(section);
    try {
      const values = await settings.values(wanted.map((setting) => setting.path));
      const rows = wanted.map((setting) => ({
        value: setting.path,
        label: setting.label,
        hint: theme.dim(`${labelFor(setting, values[setting.path])}  ·  ${setting.help}`),
      }));
      openList({
        kind: "settings",
        title: theme.label(section === undefined ? "settings" : `${section} settings`),
        rows: () => rows,
        modal: true,
        accept: (row) => {
          if (row.value === "defaultModel") {
            // The catalog is searched, not listed: this is `/model ` typed by hand.
            // The modal list goes first, or `refreshCompletion` would not open.
            const draft = "/model ";
            store.update({ overlay: undefined, draft, cursor: draft.length, historyIndex: undefined });
            refreshCompletion(draft, draft.length);
            return;
          }
          openSettingValues(row.value, section);
        },
      });
    } catch (error) {
      fail(problem(error));
    }
  };

  /** The second list: what one setting can be. Its rows are the schema's words. */
  const openSettingValues = (path: string, section: SettingSection | undefined): void => {
    const setting = settingAt(path);
    if (setting === undefined) return;

    openList({
      kind: "values",
      title: theme.label(setting.label),
      rows: () =>
        setting.choices.map((choice) => ({
          // Rows carry strings, so the value travels encoded and comes back
          // parsed — `false` and `"false"` are different settings.
          value: JSON.stringify(choice.value),
          label: choice.label,
        })),
      modal: true,
      accept: (row) => void applySetting(path, row.value),
      // Back to the settings list it came from, so changing two settings does
      // not mean typing the command twice.
      back: () => void openSettings(section),
    });
  };

  /**
   * Writing one setting, and saying what that did to this session.
   *
   * For most of these settings the change is not in force until something is
   * rebuilt, so the row's promise (`applies`) is repeated here as an outcome.
   */
  const applySetting = async (path: string, encoded: string): Promise<void> => {
    const setting = settingAt(path);
    const settings = deps.settings;
    if (setting === undefined || settings === undefined) return;

    const value: unknown = JSON.parse(encoded);
    store.update({ overlay: undefined });

    try {
      const file = await settings.save({ path, value, layer: setting.layer });

      // The session's own copy, for the one setting the policy reads late: the
      // file is where it lives, and this makes it true before the next build.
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
   * Nothing here is remembered once `done` has run: a flow that kept its
   * answers would keep an API key alive for the session.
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

  /** Types that sign in instead of taking a key. */
  const signsIn = (type: string | undefined): boolean =>
    type !== undefined && builtinOAuthMethods[type] !== undefined;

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
      const listed = await listProviders();
      const rows: SelectRow<string>[] = listed.map((provider) => ({
        value: provider.name,
        label: provider.name,
        hint: theme.dim(`${provider.type}  ·  ${providerHint(provider)}`),
      }));

      openList({
        kind: "providers",
        title,
        rows: () => [...rows, { value: "", label: "add a provider…" }],
        modal: true,
        accept: (row) => {
          // The empty value is the "add one" row; a provider never has that name.
          if (row.value === "") {
            openProviderTypes();
            return;
          }
          const name = row.value;
          const provider = listed.find((entry) => entry.name === name);
          connect({ name, signsIn: provider?.signsIn === true }, afterConnect(name));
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
   * A browser sign-in, waited for here. The field stays up the whole
   * time: it is where an address is pasted when the browser cannot come back by
   * itself, and the only thing on screen `Esc` can cancel.
   */
  const signInTo = async (
    name: string,
    start: (() => Promise<SignInHandle>) | undefined,
    fromTerminal: string,
    then: () => void,
  ): Promise<void> => {
    store.update({ overlay: undefined });
    if (start === undefined) {
      say([theme.dim(`sign in from a terminal: ${fromTerminal}`)]);
      return;
    }

    let handle: SignInHandle;
    try {
      handle = await start();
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
    let over = false;
    let waiting: typeof flow;
    const ask = (): void => {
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
        async (answers) => {
          try {
            await handle.paste(answers["address"] ?? "");
          } catch (error) {
            // A wrong address leaves the sign-in waiting, so the field comes back for another.
            if (over) return;
            say([theme.warning(error instanceof Error ? error.message : String(error))]);
            ask();
          }
        },
        () => {
          stopped = true;
          handle.cancel();
        },
      );
      waiting = flow;
    };
    ask();

    try {
      await handle.done;
    } catch (error) {
      over = true;
      if (flow === waiting) endFlow();
      if (!stopped) fail(problem(error));
      return;
    }
    over = true;
    // Still open when the browser came back by itself.
    if (flow === waiting) endFlow();
    say([theme.success(`signed in to ${name}`)]);
    then();
  };

  const signInToProvider = (name: string, then: () => void): Promise<void> => {
    const start = deps.signIn;
    return signInTo(name, start === undefined ? undefined : () => start(name), `${APP_NAME} login ${name}`, then);
  };

  /**
   * Gets a provider to where it can answer, then carries on: to the model list
   * from the provider screen, or back to the pick that was waiting on a key.
   */
  const connect = (provider: { name: string; signsIn: boolean }, then: () => void): void => {
    if (provider.signsIn) {
      void signInToProvider(provider.name, then);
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
    openList({
      kind: "provider-types",
      title: theme.label("what does it speak"),
      rows: () => [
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
      modal: true,
      accept: (row) => askNewProvider(row.value),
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
      if (signsIn(type)) void signInToProvider(name, afterConnect(name));
      else afterConnect(name)();
    });
  };

  /**
   * The config entry and the key go to two different files.
   *
   * The entry is a setting and belongs beside the others; the key is not, and
   * `setConfigValue` refuses it outright. The config files are the shareable
   * ones, and this one lives where the agent cannot read it.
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
      // here, so nothing waits for a restart.
      return true;
    } catch (error) {
      fail(problem(error));
      return false;
    }
  };

  /** What `↑` walks after a resume: this session's prompts, not the last one's. */
  const promptsFrom = (session: Session): UserInput[] =>
    session.messages.flatMap((message) => (message.role === "user" ? [userInputOf(message)] : []));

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
      // What a previous process left running is gone; the model hears so with the next turn.
      runtime?.tasks.recover(records);
      deps.onSession?.(session);
      store.update({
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
      // `source: "user"` outranks anything the model writes later.
      await chat.append([{ type: "title", title, source: "user" }]);
      store.update({ title });
      say([theme.success(`renamed to ${title}`)]);
    } catch (error) {
      fail(problem(error));
    }
  };

  const sessionInfoLines = (): string[] => {
    const state = store.get();
    const model = state.model;
    const { session } = chat;

    return [
      `${theme.label("session")} ${session.id}`,
      `${theme.label("title")}   ${state.title ?? theme.dim("(none yet)")}`,
      `${theme.label("model")}   ${model.provider}:${model.id}${
        model.ref === model.id ? "" : theme.dim(` (${model.ref})`)
      }`,
      `${theme.label("turns")}   ${String(session.messages.length)} messages`,
      `${theme.label("cost")}    ${formatCost(state.costMicros, true)}`,
      `${theme.label("started")} ${timestamp(session.createdAt)}`,
    ];
  };

  /**
   * `/auto` and `/yolo` — the same switch `Shift+Tab` throws, plus the one
   * thing a keystroke cannot say: why the mode is not on offer.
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

  /** `/tools` and `/doctor` are the CLI commands, run by the host. */
  const report = async (name: "tools" | "doctor"): Promise<void> => {
    if (deps.report === undefined) {
      say([theme.dim(`/${name} is not available in this front end`)]);
      return;
    }
    try {
      // The live mode, not the one the process started in: the report must
      // show the policy in force now.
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
   * every keystroke rather than kept, so a refreshed catalog is used.
   */
  const modelOptions = (): readonly ModelOption[] =>
    deps.models?.() ?? deps.modelProfiles.map((profile) => ({ ref: profile, profile: true }));

  /**
   * A menu under what is being typed. `Tab` and a click fill the row in;
   * `Enter` does too, or sends the line when the row would add nothing to it.
   */
  const openCompletion = (span: CompletionSpan, rows: readonly SelectRow<string>[]): void => {
    const fill = (row: SelectRow<string>): void => {
      const applied = applyCompletion(store.get().draft, span, row.value);
      store.update({ overlay: undefined, ...applied, historyIndex: undefined });
      // `/model ` taken from the menu opens its own search at once.
      if (span.kind === "commands") refreshCompletion(applied.draft, applied.cursor);
    };

    // The model and effort lists are pickers: `Enter` takes the row and acts,
    // since the title promises exactly that. `Tab` is the key that only completes.
    const picker = span.kind === "models" || span.kind === "efforts";
    const forSession = span.kind === "models" ? useForSession : effortForSession;

    openList({
      kind: span.kind,
      rows: () => rows,
      modal: false,
      span,
      // The two keys differ only in what they leave behind, so the list says which is which.
      ...(picker ? { title: theme.dim(PICKER_KEYS) } : {}),
      accept: (row, how) => {
        if (how !== "enter") return fill(row);
        const draft = store.get().draft;
        const applied = applyCompletion(draft, span, row.value);
        if (picker) return submitLine(applied.draft);
        // A completion that adds nothing is a line somebody has finished typing.
        if (applied.draft.trim() !== draft.trim()) return fill(row);
        submitLine(draft);
      },
      ...(picker
        ? {
            ctrl: {
              // This session only; `Enter` is the one that also saves it as the default.
              s: (row: SelectRow<string>) => {
                // The line was a command being written, and this answers it.
                store.update({ overlay: undefined, draft: "", cursor: 0, attachments: [], historyIndex: undefined });
                void forSession(row.value);
              },
            },
          }
        : {}),
    });
  };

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
      openCompletion(span, rows);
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
        openCompletion(span, rows);
      })
      .catch(() => {
        /* a listing that failed is a menu that does not open */
      });
  };

  const edit = (next: { draft: string; cursor: number }): void => {
    typed();
    store.update({ draft: next.draft, cursor: next.cursor, historyIndex: undefined });
    refreshCompletion(next.draft, next.cursor);
  };

  const submitLine = (line: string): void => {
    typed();
    const text = line.trim();
    if (text === "") return;
    // Only the images whose markers are still in the text go, numbered again.
    const prompt = takePrompt(text, store.get().attachments);

    store.update((state) => ({
      history: [...state.history, prompt],
      historyIndex: undefined,
      draft: "",
      cursor: 0,
      attachments: [],
      hint: undefined,
      overlay: undefined,
    }));

    if (text.startsWith("/")) {
      void command(text);
      return;
    }

    if (chat.agent === undefined) {
      // Said, not swallowed: the prompt is in the history under `↑`.
      fail("no model selected — type /model to pick one, then send this again");
      return;
    }

    // A turn takes minutes, so the composer keeps accepting lines: one sent
    // during a turn steers it, entering before the model's next call.
    if (store.get().status === "running") {
      const images = prompt.attachments.length;
      store.update((state) => ({ queue: [...state.queue, prompt] }));
      say([theme.dim(`queued: ${prompt.text}${images === 0 ? "" : ` [${String(images)} ${images === 1 ? "image" : "images"}]`}`)]);
      chat.steer(prompt).catch((error: unknown) => fail(problem(error)));
      return;
    }

    chat.send(prompt).catch((error: unknown) => fail(problem(error)));
  };

  /** Once per model, so a second screenshot does not say it again. */
  const warnedAbout = new Set<string>();

  const attachImage = (bytes: Uint8Array): void => {
    let image: Attachment;
    try {
      image = imageFromBytes(bytes);
    } catch (error) {
      fail(problem(error));
      return;
    }
    const state = store.get();
    const marker = imageMarker(state.attachments.length + 1);
    // A space after, so what is typed next does not run into the marker.
    const next = insert({ draft: state.draft, cursor: state.cursor }, `${marker} `);
    store.update({ attachments: [...state.attachments, image] });
    edit(next);

    const model = chat.agent?.model;
    const note = model === undefined ? undefined : imagesNote(model);
    if (model !== undefined && note !== undefined && !warnedAbout.has(model.modelId)) {
      warnedAbout.add(model.modelId);
      say([theme.warning(note)]);
    }
  };

  const pasteImage = async (): Promise<void> => {
    const read = deps.clipboard?.readImage;
    if (read === undefined) {
      fail("this terminal has no clipboard to read images from");
      return;
    }
    const got = await read();
    if (got.kind === "unavailable") fail(`cannot paste an image: ${got.reason}`);
    else if (got.kind === "empty") store.update({ hint: "no image on the clipboard" });
    else attachImage(got.bytes);
  };

  const pastePath = async (text: string): Promise<boolean> => {
    const path = pastedPath(text);
    if (path === undefined || deps.readFile === undefined) return false;
    const bytes = await deps.readFile(path);
    if (bytes === undefined || !looksLikeImage(bytes.subarray(0, 16))) return false;
    attachImage(bytes);
    return true;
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
      case "tasks":
        openTasks();
        return;
      case "mcp":
        openMcp();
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

  /** What a start builds: what the session ran on, unless `--model` named one. */
  const firstBuild = async (): Promise<string | undefined> => {
    if (deps.model === undefined) return rebuildFor(deps.session);
    await rebuild();
    return undefined;
  };

  /**
   * Leads a start that has no agent to one: the key its model's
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
    // No model, a default that names nothing here, or a provider with no key
    // is fixable here, so it is not a failed start. A model named by flag is
    // not replaced, but its missing key is still asked for.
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
    // A build proves nothing about a sign-in: the token is read per request, so
    // a model can be set with nobody signed in; the first prompt finds out.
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
  // uses, so the history reads the same wherever it is printed.
  if (deps.session.messages.length > 0) {
    const records = (await deps.store.records(deps.session.id)) ?? [];
    runtime?.tasks.recover(records);
    store.update((state) => ({
      transcript: [...state.transcript, ...replay(records, build?.tools)],
    }));
  }
  if (store.get().costMicros === undefined) void refreshTotals(deps.session.id);

  return {
    store,
    get session() {
      return chat.session;
    },

    submit: submitLine,

    edit,
    pasteImage,
    pastePath,

    moveOverlay(delta) {
      const overlay = store.get().overlay;
      if (overlay === undefined) return;
      store.update({
        overlay: { ...overlay, index: moveSelection(overlay.rows, overlay.index, delta) },
      });
    },

    acceptOverlay(index, how = index === undefined ? "tab" : "pick") {
      const overlay = store.get().overlay;
      if (overlay === undefined || list === undefined) return;
      const row = selectedRow(overlay.rows, index ?? overlay.index);
      if (row !== undefined) list.accept(row, how);
    },

    overlayKey(letter) {
      const overlay = store.get().overlay;
      const action = list?.ctrl?.[letter];
      if (overlay === undefined || action === undefined) return false;
      const row = selectedRow(overlay.rows, overlay.index);
      if (row !== undefined) action(row);
      return true;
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

      // Taken and cleared before `done` runs: the field holding a key must not
      // still be in the state while the promise is in flight, since the frame
      // can be torn down and drawn again at that point.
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
      if (list?.back !== undefined) list.back();
      else store.update({ overlay: undefined });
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

    watchAgent,
    closeAgent,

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
      if (!chat.busy) return false;
      // Cancelling means cancelling: what was typed and not taken goes back to
      // the composer, and nothing starts on its own afterwards.
      const back = chat.recall();
      const started = chat.abort();
      if (back.length > 0) {
        const current = store.get();
        const joined = joinPrompts([...back, { text: current.draft, attachments: current.attachments }]);
        store.update({ queue: [], draft: joined.draft, cursor: joined.draft.length, attachments: joined.attachments });
      }
      // Refusing an open card here lets the step end: left open, it would hold
      // the tool call while the abort waits on the question. `Esc` cancels the
      // turn; a single call is refused with `n`.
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
      const open = store.get().approval;
      if (open !== undefined) approvedRuns.add(open.run);
      open?.resolve({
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
       * The session first, the answer second, the file last. Answering
       * releases the loop, so the override must already be in place. A grant
       * that only reached the file would not hold until the next build, and
       * the next call of the command would ask again.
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
      // The mode moves before the answer: answering releases the loop, so the
      // next call can be judged before the rest of this function runs.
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
      // the file, and saying so is clearer than a keystroke that looks broken.
      if (mode === state.permission) {
        say([theme.dim(`permission mode is fixed at ${mode} in this session`)]);
        return;
      }

      // No rebuild: the mode is read when each call is judged, so the change
      // lands mid-turn. It shows on the composer's edge, so nothing goes to the
      // transcript, where a repeated key would fill it with its own echo.
      //
      // The card's "auto" row comes and goes with the mode, so the cursor keeps
      // the same answer rather than the same row number.
      const choice = approvalRows(state)[state.approvalChoice]?.value;
      const index = approvalRows({ ...state, permission: mode }).findIndex(
        (row) => row.value === choice,
      );
      store.update({ permission: mode, approvalChoice: Math.max(0, index) });
    },

    requestExit() {
      const state = store.get();
      say([
        "",
        theme.dim(
          `session ${chat.session.id}${state.costMicros === undefined ? "" : `  ·  ${formatCost(state.costMicros, true)}`}`,
        ),
      ]);
      store.update({ exitCode: 0 });
    },

    close: async () => {
      unpark();
      endList();
      await closeChat();
      await build?.close();
      build = undefined;
    },
  };
}
