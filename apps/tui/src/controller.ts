import {
  applyCompaction,
  isAgentError,
  run,
  userMessage,
  type ApprovalHandler,
  type ApprovalResolution,
  type ModelMessage,
  type Session,
} from "@wraith-ai/core";
import {
  createProseStream,
  formatCost,
  formatEvent,
  formatMessage,
  timestamp,
  type Theme,
} from "@wraith-ai/ui-kit";
import { COMMANDS, helpLines, parseCommand } from "./commands";
import { applyCompletion, completionAt, fuzzyRank } from "./completion";
import type { TuiBuild, TuiDeps } from "./deps";
import { contextMeter, contextPercent } from "./meter";
import { findMatches, stepMatch } from "./search";
import { moveSelection, selectedRow, type SelectRow } from "./select";
import { transcriptText } from "./transcript";
import {
  createTuiStore,
  FRAME_MODES,
  nextApprovalMode,
  type ApprovalMode,
  type FrameMode,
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

export interface Controller {
  store: TuiStore;
  /** A line from the composer: a prompt, or a command when it opens with `/`. */
  submit(line: string): void;
  /** `Esc`: answers an open card, else aborts the turn (§8.3.1, rule 4). */
  cancel(): void;
  answerApproval(resolution: ApprovalResolution): void;
  /** Answers the open card and stops asking for the rest of this turn. */
  approveRest(): void;
  /** Answers the open card and hands the next question to the classifier. */
  approveAndAuto(): void;
  /** `Shift+Tab`: the next mode this session can reach. Works mid-turn. */
  cycleApprovalMode(): void;
  /** `Ctrl+L`: throw the screen away and draw it again (§8.3.2, ConPTY). */
  repaint(): void;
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
  moveOverlay(delta: number): void;
  /** `Tab`: takes the highlighted row. */
  acceptOverlay(index?: number): void;
  /** `Enter`: takes the row, or sends the line when it would add nothing. */
  acceptOrSubmit(): void;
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
    queue: [],
    status: "idle",
    permission: deps.permission,
    modes: deps.modes,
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
  /** What `/model` chose, replayed into every later build (`Shift+Tab` too). */
  let modelOverride: string | undefined;
  /**
   * "Yes to everything from here on" — for this turn only, and reset when the
   * next one starts. A blanket approval that outlived the request it was given
   * for would be `--yolo` arrived at by accident.
   */
  let approveEverything = false;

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
      store.update({
        approval: {
          request,
          resolve: (resolution) => {
            store.update({ approval: undefined, approvalChoice: 0 });
            resolve(resolution);
          },
        },
        // Every card opens on its least committing row. Carrying the cursor
        // over from the last question would put it wherever somebody left it,
        // which for one of the rows means "and change the mode too".
        approvalChoice: 0,
        // The card is the more committing question; a menu or the reader under
        // it would take the same arrows.
        overlay: undefined,
        viewer: undefined,
      });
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
      human,
      ...(modelOverride === undefined ? {} : { model: modelOverride }),
    });

    const previous = build;
    build = next;
    await previous?.close();

    store.update({
      model: { ref: next.modelRef, id: next.modelId, provider: next.providerName },
      contextLimit: next.contextLimit,
      contextPolicy: next.contextPolicy,
      classifierProblem: next.classifierProblem,
    });
  };

  const say = (lines: readonly string[]): void => store.append(lines);

  const problem = (error: unknown): string =>
    isAgentError(error)
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error);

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
    if (active === undefined) return;

    const session = store.get().session;
    // Asked before the turn, because after it there is a user message either
    // way and a resumed session must not be re-titled from its middle (§5.7).
    const firstTurn = session.messages.length === 0;
    approveEverything = false;

    store.update((state) => ({
      status: "running",
      hint: undefined,
      transcript: [...state.transcript, ...formatMessage(userMessage(prompt), { theme }), ""],
    }));

    const controller = new AbortController();
    abort = controller;

    /**
     * The whole difference between this and `wraith run`, and the entire value
     * of the frame: settled blocks go to the transcript exactly as the CLI
     * writes them, and the block still being written is redrawn on every delta
     * instead of waiting for its closing fence (§8.1).
     */
    // No width: the transcript holds logical lines and the frame wraps them at
    // paint time. Wrapping here would bake the terminal's width at the moment
    // the sentence arrived into a line nobody can re-wrap afterwards, which is
    // the whole reason a resize looks broken in every other Ink front end
    // (§8.3.2).
    const prose = createProseStream({ theme });
    let proseOpen = false;
    let inline = "";

    const flushInline = (): void => {
      if (inline === "") return;
      say(inline.split("\n"));
      inline = "";
    };

    const flushProse = (): void => {
      if (!proseOpen) return;
      const rest = prose.flush();
      proseOpen = false;
      store.update((state) => ({
        transcript: [...state.transcript, ...rest],
        pending: [],
      }));
    };

    try {
      const stream = run(active.agent, { session, prompt }, { signal: controller.signal });

      let step = await stream.next();
      while (step.done !== true) {
        const event = step.value;

        if (event.type === "text-delta") {
          proseOpen = true;
          const settled = prose.push(event.text);
          const tail = prose.pending();
          store.update((state) => ({
            transcript: settled.length === 0 ? state.transcript : [...state.transcript, ...settled],
            pending: tail,
          }));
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

        // The card asks and shows the answer, so rendering the approval events
        // as well would say all of it twice — the lesson from M5.
        const rendered = formatEvent(event, theme, {
          approvalsPromptedElsewhere: true,
          tools: active.tools,
        });
        if (rendered.inline !== undefined) inline += rendered.inline;
        if (rendered.lines !== undefined && rendered.lines.length > 0) {
          flushInline();
          say(rendered.lines);
        }

        step = await stream.next();
      }

      flushInline();
      flushProse();

      const result = step.value;

      // Rule 1 (§8.3.1): the next turn continues from what the run returned.
      // Compaction may have rewritten the history mid-run, and re-reading the
      // log would be a second road to the same place — the illness
      // `applyCompaction` already cured once in this project (§5.11).
      const advanced: Session = {
        ...session,
        messages: result.messages,
        updatedAt: Date.now(),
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
      flushInline();
      flushProse();
      say([theme.danger(problem(error))]);
    } finally {
      abort = undefined;
      // A card left open would hold a promise nobody is going to answer, and
      // the next turn would deadlock on a question already off the screen.
      store.get().approval?.resolve({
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
      ...(deps.modelProfiles.length === 0
        ? [theme.dim("no profiles configured — pass provider:model to /model")]
        : [
            theme.dim("profiles:"),
            ...deps.modelProfiles.map((profile) => `  ${profile}`),
          ]),
    ];
  };

  const setModel = async (ref: string): Promise<void> => {
    if (ref === "") {
      say(modelLines());
      return;
    }
    if (busy("/model")) return;

    const previous = modelOverride;
    modelOverride = ref;
    try {
      await rebuild();
      const model = store.get().model;
      say([theme.success(`model → ${model.provider}:${model.id}`)]);
      // The history and the transcript stay; only the model changed. Writing
      // this to the config file would turn one experiment into the project's
      // default, which is somebody else's decision (§8.3.1, rule 5).
      say([theme.dim("this session only — wraith config set models.default to keep it")]);
    } catch (error) {
      modelOverride = previous;
      say([theme.danger(problem(error))]);
    }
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
      say([theme.danger(problem(error))]);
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
   * `/compact` is a button on the mechanism from M4, not a second one.
   *
   * It asks the same `maybeCompact` the loop asks before every request, which
   * means it declines while the history still fits — and says so, rather than
   * pretending. Forcing a summary below the threshold would need a second
   * entry point in the core's `Compactor`, and M7 changes the core in exactly
   * one place (§M7).
   */
  const compactNow = async (): Promise<void> => {
    if (busy("/compact")) return;

    const compactor = build?.agent.compactor;
    if (compactor === undefined) {
      say([theme.dim("compaction is off: no context window is known for this model")]);
      return;
    }

    const state = store.get();
    const session = state.session;
    try {
      const result = await compactor.maybeCompact({
        messages: session.messages,
        ...(state.lastInputTokens === undefined
          ? {}
          : { lastInputTokens: state.lastInputTokens }),
      });

      if (result === null) {
        const meter = contextMeter(state);
        say([
          theme.dim(
            meter === undefined
              ? "nothing to compact yet"
              : `nothing to compact yet — ${String(contextPercent(meter))}% of the threshold is in use`,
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
      say([theme.danger(problem(error))]);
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
      (error: unknown) => say([theme.danger(`could not open an editor: ${problem(error)}`)]),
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
      say([theme.danger(problem(error))]);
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
      if (session === null) {
        say([theme.danger(`no session "${id}" in this project`)]);
        return;
      }

      await rebuild({ session });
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

      const tools = build?.tools;
      say([
        "",
        theme.label(`— resumed ${session.id} —`),
        "",
        ...session.messages.flatMap((message) => [
          ...formatMessage(message, {
            theme,
            ...REPLAY,
            ...(tools === undefined ? {} : { tools }),
          }),
          "",
        ]),
      ]);
      await refreshTotals(session.id);
    } catch (error) {
      say([theme.danger(problem(error))]);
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
      say([theme.danger(problem(error))]);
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
      say([theme.danger(problem(error))]);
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
      say([theme.danger(problem(error))]);
    }
  };

  const commandRows = (query: string): SelectRow<string>[] =>
    fuzzyRank(COMMANDS, query, (specification) => specification.name).map((specification) => ({
      value: `/${specification.name}`,
      label: `/${specification.name}${specification.args === undefined ? "" : ` ${specification.args}`}`,
      hint: specification.summary,
    }));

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

    if (span.kind === "commands") {
      const rows = commandRows(span.query);
      if (rows.length === 0) {
        close();
        return;
      }
      store.update({ overlay: { kind: "commands", rows, index: 0, modal: false, span } });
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
      case "new":
        await startNewSession();
        return;
      case "compact":
        await compactNow();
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
      default:
        say([
          theme.danger(`unknown command: /${parsed.name}`),
          theme.dim("type /help for the list"),
        ]);
    }
  };

  await rebuild();

  const opening = [
    theme.dim(`${deps.version}  ${deps.cwd}`),
    theme.dim(`session ${deps.session.id}  ·  ${store.get().model.ref}  ·  /help for commands`),
    ...deps.notices.map((notice) => theme.warning(notice)),
    "",
  ];
  if (deps.session.messages.length > 0) {
    // A resumed conversation is shown with the same formatter `sessions show`
    // uses, so the history reads the same wherever it is printed (§8.1).
    for (const message of deps.session.messages) {
      opening.push(
        ...formatMessage(message, {
          theme,
          ...REPLAY,
          ...(build === undefined ? {} : { tools: build.tools }),
        }),
        "",
      );
    }
  }
  say(opening);
  if (store.get().costMicros === undefined) void refreshTotals(deps.session.id);

  return {
    store,

    submit: submitLine,

    edit(next) {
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

      if (overlay.span === undefined) return;
      const applied = applyCompletion(state.draft, overlay.span, row.value);
      store.update({ overlay: undefined, ...applied, historyIndex: undefined });
    },

    acceptOrSubmit() {
      const state = store.get();
      const overlay = state.overlay;
      const row = overlay === undefined ? undefined : selectedRow(overlay.rows, overlay.index);

      if (overlay?.span !== undefined && row !== undefined) {
        const applied = applyCompletion(state.draft, overlay.span, row.value);
        // A completion that adds nothing is a line somebody has finished typing.
        if (applied.draft.trim() !== state.draft.trim()) {
          store.update({ overlay: undefined, ...applied, historyIndex: undefined });
          return;
        }
      }

      submitLine(state.draft);
    },

    closeOverlay() {
      store.update({ overlay: undefined });
    },

    repaint() {
      store.update({ suspend: "repaint", viewer: undefined, overlay: undefined });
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
      withViewer((viewer) => ({ viewer: { ...viewer, typing } }));
    },

    // The box shuts, the query and its matches stay: `Esc` here means "stop
    // typing", and the one that means "stop reading" is the next one.
    closeSearch() {
      withViewer((viewer) => ({ viewer: { ...viewer, typing: undefined } }));
    },

    cancel() {
      if (abort === undefined) return;
      abort.abort();
      // A card left open would hold the tool call, and the abort would be
      // waiting on the very question it is trying to walk away from. Refusing
      // it here is what lets the step end at all — `Esc` cancels the *turn*,
      // and a single call is refused with `n` (§8.3.1).
      store.get().approval?.resolve({
        decision: "denied",
        reason: "the user cancelled the turn",
      });
      say([theme.warning("cancelling — finishing the current step")]);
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
      // mid-turn (§8.3.1, rule 6).
      store.update({ permission: mode });
      say([theme.success(`permissions → ${mode}`)]);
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
      await build?.close();
      build = undefined;
    },
  };
}
