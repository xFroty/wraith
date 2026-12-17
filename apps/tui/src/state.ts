import type {
  ApprovalMode,
  ApprovalRequest,
  ApprovalResolution,
  Attachment,
  CompactionPolicy,
  UserInput,
} from "@wraith-ai/core";
import { stripAnsi, type TableBlock } from "@wraith-ai/ui-kit";
import type { CompletionSpan } from "./completion";
import type { SessionPermissions } from "./deps";
import type { SelectRow } from "./select";
import type { Selection } from "./selection";

/**
 * Everything the application knows, kept outside React.
 *
 * Switching frames is `unmount()` followed by `render()`, and anything in
 * `useState` disappears at that moment: the conversation, the queue, the
 * permission mode, the half-typed line. Components read this store through
 * `useSyncExternalStore`; the store is the single writer and the tree is a
 * projection of it.
 */

export type TurnStatus = "idle" | "running";

// Lines arrive already painted, without a role. The writer tags each one on
// the way in, because nothing downstream can recover the role.
export type TranscriptRole = "user" | "assistant" | "tool" | "system" | "error";

export const TRANSCRIPT_ROLES: readonly TranscriptRole[] = [
  "user",
  "assistant",
  "tool",
  "system",
  "error",
];

export interface TranscriptLine {
  readonly text: string;
  readonly role: TranscriptRole;
  /** Pinned to the right edge of the row it opens: a time, a count. */
  readonly right?: string | undefined;
  /**
   * Characters at the start that mark the line rather than say anything — the
   * prompt's `❯ `. A selection never includes them.
   */
  readonly lead?: number | undefined;
  /**
   * A table row, fitted to the width the frame draws at rather than wrapped.
   * `text` is the row at natural width: what search, copy and the editor get.
   */
  readonly table?: { readonly block: TableBlock; readonly row: number } | undefined;
}

/**
 * Which of the two frames draws. The same value is a dependency, a setting
 * and a piece of runtime state.
 */
export type FrameMode = "fullscreen" | "classic";

export const FRAME_MODES: readonly FrameMode[] = ["fullscreen", "classic"];

export type { ApprovalMode };

/**
 * Every mode there is, in cycle order. What a given session may *reach* is a
 * subset settled at launch and carried in `TuiState.modes`.
 */
export const APPROVAL_MODES: readonly ApprovalMode[] = ["ask", "auto", "yolo"];

/**
 * `Shift+Tab` walks the reachable set and wraps: the set, not
 * `APPROVAL_MODES`. `yolo` is in it only for a session started with `--yolo`
 * or a config file that says so.
 */
export function nextApprovalMode(
  mode: ApprovalMode,
  modes: readonly ApprovalMode[],
): ApprovalMode {
  if (modes.length === 0) return mode;
  const index = modes.indexOf(mode);
  return modes[(index + 1) % modes.length] ?? mode;
}

/**
 * A list open over the composer, as it is drawn. `modal` is the difference
 * between the picker (keys are the list's) and a completion (keys go on
 * typing, rows are recomputed from the result). What a row does is not here:
 * the controller keeps that beside the store, from the same `openList` call.
 */
export interface Overlay {
  /** Which list it is, for a test to ask. Nothing branches on it. */
  kind: string;
  /** A heading over the rows. Pickers have one; completions do not need it. */
  title?: string | undefined;
  rows: readonly SelectRow<string>[];
  index: number;
  modal: boolean;
  /** Completions only: the span of the draft an accepted row replaces. */
  span?: CompletionSpan | undefined;
  /** The line under the rows saying what the keys do here. */
  keys: string;
  /** Whether `1`–`9` take a row outright: not where taking one acts at once. */
  digits: boolean;
}

/**
 * A single value being typed, outside the composer. An API key typed into the
 * composer would land in `draft`, in the prompt history `↑` walks, and in the
 * transcript that `[` writes to the terminal's scrollback and `e` hands to
 * `$EDITOR`.
 */
export interface Entry {
  /** What is being filled in, over the field. */
  title: string;
  label: string;
  value: string;
  cursor: number;
  /** Drawn as dots, and never echoed anywhere else. */
  secret: boolean;
  /** Whether `Enter` on an empty field means "skip" rather than nothing. */
  optional: boolean;
}

/**
 * The transcript reader (`Ctrl+O`) and what it is looking for.
 *
 * The alternate screen has no terminal scrollback, so old lines are reachable
 * only through what the app draws itself.
 */
export interface Viewer {
  /** The query the matches came from. Empty means nothing has been searched. */
  query: string;
  /** The search box, with what has been typed so far. Absent means it is shut. */
  typing?: string | undefined;
  /** Transcript line indices that matched, in order. */
  matches: readonly number[];
  /** Which match the view is on; `-1` when there are none. */
  match: number;
}

/**
 * Work that cannot happen while Ink holds the screen, done between unmounting
 * the tree and drawing it again (`startTui`). `scrollback` writes the
 * conversation to the terminal's scrollback; `editor` hands it to `$EDITOR`.
 *
 * `repaint` does nothing in the gap. ConPTY keeps fragments of an old frame
 * when a new one is written by moving the cursor rather than clearing, and
 * Ink's `clear()` does not remove them. Unmounting and mounting the tree again
 * leaves the alternate screen and returns to a fresh one.
 */
export type Suspend = "scrollback" | "editor" | "repaint";

export interface ComposerSelection {
  readonly anchor: number;
  readonly focus: number;
  /** Whether the button is still down. */
  readonly dragging: boolean;
}

/** A question on screen, and the promise the tool registry is waiting on. */
export interface OpenApproval {
  request: ApprovalRequest;
  /** The would-be change, painted once when the card opens; absent when the tool could not say. */
  diff?: readonly string[] | undefined;
  /**
   * The run that asked. "For the rest of this turn" is granted to it alone: an
   * agent working in the background asks from a run of its own.
   */
  run: string;
  /** Who asks, when it is an agent the session's agent started rather than that agent. */
  agent?: string | undefined;
  resolve(resolution: ApprovalResolution): void;
}

export interface ModelIdentity {
  /** Profile name or `provider:model`, as the user would type it. */
  ref: string;
  id: string;
  provider: string;
  /** The effort the next turn sends; absent is the provider's default. */
  effort?: string | undefined;
}

/**
 * What the turn is doing, as its events last said. `waiting` is the only kind in which
 * nothing has come back from the model yet, and the line is drawn faded for it.
 */
export type ActivityKind =
  | "waiting"
  | "working"
  | "thinking"
  | "writing"
  | "preparing"
  | "running"
  | "compacting";

export interface Activity {
  /** When the turn began. Kept here, so `/tui` does not start the clock again. */
  readonly since: number;
  readonly kind: ActivityKind;
  /** The tools `preparing` and `running` are about, in the order they started. */
  readonly tools: readonly string[];
}

/**
 * An agent's conversation, drawn in place of the session's own. The session
 * keeps writing to its `transcript` meanwhile; only the frame looks here.
 */
export interface AgentView {
  /** The agent's id, which is also its task's. */
  id: string;
  /** Its type and what it was asked to do. */
  label: string;
  transcript: TranscriptLine[];
  pending: TranscriptLine[];
  activity?: Activity | undefined;
  /** The session's own scroll, given back on the way out. */
  mainScroll: number;
}

/** What the frame draws: the session's conversation, or the agent's being watched. */
export function onScreen(
  state: TuiState,
): Pick<TuiState, "transcript" | "pending" | "activity"> {
  return state.agentView ?? state;
}

/** How the model reads in the chrome: the id, and the effort when one is set. */
export function modelCaption(model: ModelIdentity): string {
  const id = `${model.provider}:${model.id}`;
  return model.effort === undefined ? id : `${id} · ${model.effort}`;
}

export interface TuiState {
  /**
   * Finished lines, already on screen. It only grows and is never recomputed:
   * a re-rendered settled markdown block flickers, which the block split in
   * `ui-kit` exists to remove.
   */
  transcript: TranscriptLine[];
  /**
   * The live tail: everything on screen whose place is not settled yet.
   *
   * Either the markdown block still being written or the tool calls still
   * waiting their turn — never both, because a step announces its calls after
   * the model has stopped talking and runs them once the stream is closed.
   * Lines, not prose, because the two arrive painted differently and nothing
   * downstream could tell them apart afterwards.
   */
  pending: TranscriptLine[];
  /** The directory the agent works in, for the top bar. */
  cwd: string;
  /**
   * Lines typed during a turn that have not entered it yet. Each goes in before
   * the next model call, or starts the next turn; `Esc` hands them back.
   */
  queue: UserInput[];
  /** Background tasks still running, for the footer. */
  tasksRunning?: number | undefined;
  status: TurnStatus;
  /** The line over the composer during a turn; absent between turns. */
  activity?: Activity | undefined;
  permission: ApprovalMode;
  /**
   * Modes `Shift+Tab` may reach in this session, in cycle order. Fixed at
   * launch and never widened from in here.
   */
  modes: readonly ApprovalMode[];
  /**
   * Permission settings this session has changed, over what the file says.
   * Replaced wholesale, never mutated: the builder memoises the composed
   * policy on this object's identity, so a mutated one gives stale verdicts.
   */
  permissions: SessionPermissions;
  /**
   * Why this session has no classifier, when it could have had one. Kept so the
   * card row that would hand the decision over can say why it cannot.
   */
  classifierProblem?: string | undefined;
  /**
   * What the session has cost, in micro-dollars, as the store projects it.
   * Never summed here: that would be a second place computing the same number.
   */
  costMicros?: number | undefined;
  /** The name the log has for this session, refreshed after every turn. */
  title?: string | undefined;
  contextLimit?: number | undefined;
  /**
   * Thresholds the context meter measures against. Carried in the state rather
   * than recomputed by the bar, so the bar and the compactor cannot disagree
   * about when the window is full.
   */
  contextPolicy?: CompactionPolicy | undefined;
  /**
   * Input tokens the last request reported — the meter's numerator. One
   * remembered number, not a running total: the window holds one conversation.
   */
  lastInputTokens?: number | undefined;
  approval?: OpenApproval | undefined;
  /**
   * Which row of the open card the cursor sits on.
   *
   * Out here rather than in the component: `/tui` unmounts the tree and mounts
   * it again, and a card open at that moment must not lose the answer somebody
   * was in the middle of choosing. Reset wherever the card is cleared, or the
   * next question opens with the cursor resting on the most permissive row
   * anybody last used.
   */
  approvalChoice: number;
  /** The picker or completion menu on screen. Never open alongside a card. */
  overlay?: Overlay | undefined;
  /** A value being typed outside the composer — a name, a URL, a key. Modal. */
  entry?: Entry | undefined;
  /** The transcript reader, when it has the frame. Never open beside a card. */
  viewer?: Viewer | undefined;
  /** An agent being watched, in place of the conversation. Full screen only. */
  agentView?: AgentView | undefined;
  /**
   * A transcript line to bring into view, cleared by the frame that obeys it.
   *
   * Only the frame can turn a line number into a scroll offset — it is the one
   * that knows the width and the height — and clearing it is what lets the same
   * line be asked for twice.
   */
  reveal?: number | undefined;
  /** An escape from the alternate screen, waiting for the tree to come down. */
  suspend?: Suspend | undefined;
  model: ModelIdentity;

  /**
   * The composer, kept here: a frame switch must not eat a half-written prompt,
   * and `Ctrl+C` clears it from outside the component that draws it.
   */
  draft: string;
  cursor: number;
  /** The images pasted into the draft; `[Image #1]` in it is the first. */
  attachments: readonly Attachment[];
  /** Prompts submitted this session, oldest first; `↑` walks back through them. */
  history: UserInput[];
  /** Where `↑` has walked to. Absent means the draft is the user's own text. */
  historyIndex?: number | undefined;

  /**
   * How far the fullscreen viewport has been scrolled up, counted in rows from
   * the bottom. Zero means following, which is the default: a growing
   * transcript needs no recalculation to stay on screen.
   *
   * The classic frame does not use it, since the terminal scrolls there. It
   * lives here so that `/tui` can swap frames without losing it.
   */
  scroll: number;
  /** Which frame is drawing right now. */
  frame: FrameMode;
  /**
   * A frame the user asked for and has not got yet. Switching unmounts the tree
   * and mounts it again with the other alternate-screen setting, so the request
   * must survive the gap.
   */
  frameRequest?: FrameMode | undefined;
  /**
   * Why the classic frame is drawing when fullscreen was asked for. Kept so
   * `/tui` with no argument can answer it.
   */
  frameFallback?: string | undefined;
  /**
   * Set by the frame once Ink has laid it out: for the fullscreen frame, that
   * is when the alternate screen demonstrably works. Before this, Ink ignoring
   * the request looks the same.
   */
  frameReady?: boolean | undefined;
  /**
   * What the fullscreen frame measured on the last pass: the viewport's height
   * and the furthest `scroll` can usefully go. The frame reports these, not the
   * keys, since only it knows the rows the layout gives once a card is open.
   */
  viewportRows?: number | undefined;
  maxScroll?: number | undefined;

  /**
   * Text chosen with the mouse, held as places in the text rather than on the
   * screen, so that it survives scrolling and a transcript that keeps growing.
   */
  selection?: Selection | undefined;
  /**
   * Text chosen with the mouse in the composer, as offsets into `draft`. The
   * next key clears it, since the draft changes under it.
   */
  composerSelection?: ComposerSelection | undefined;

  /** One line under the composer: a warning, a hint, an armed `Ctrl+C`. */
  hint?: string | undefined;
  /** Set once, when the application should leave, to the code it leaves with. */
  exitCode?: number | undefined;
}

export interface TuiStore {
  /** Stable identity between updates, as `useSyncExternalStore` requires. */
  get(): TuiState;
  subscribe(listener: () => void): () => void;
  /** Writes and notifies — unless the patch changes nothing, which is silent. */
  update(patch: Partial<TuiState> | ((state: TuiState) => Partial<TuiState>)): void;
  /** Adds finished lines to the transcript, which only ever grows. */
  append(lines: readonly string[], role: TranscriptRole): void;
}

/**
 * Whether a patch would leave the state exactly as it is. Compares with
 * `Object.is`, so an array must be replaced wholesale, never mutated, or the
 * change goes unseen.
 */
function unchanged(state: TuiState, patch: Partial<TuiState>): boolean {
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.is(state[key as keyof TuiState], value)) return false;
  }
  return true;
}

// Exported for the writers that add lines and set something else in one patch;
// two calls there would be two React passes per block.
export function tag(
  lines: readonly string[],
  role: TranscriptRole,
): TranscriptLine[] {
  return lines.map((text) => ({ text, role }));
}

const GAP: TranscriptLine = { text: "", role: "system" };

const blank = (line: TranscriptLine): boolean => stripAnsi(line.text).trim() === "";

/**
 * `next`, with a blank row in front where it crosses between the model's prose
 * and anything else. Lines of one kind stay packed: a run of tool calls is one
 * block, and so is one answer.
 */
export function spaced(
  last: TranscriptLine | undefined,
  next: readonly TranscriptLine[],
): TranscriptLine[] {
  const first = next[0];
  if (last === undefined || first === undefined || blank(last) || blank(first)) return [...next];
  return (last.role === "assistant") === (first.role === "assistant") ? [...next] : [GAP, ...next];
}

export function createTuiStore(initial: TuiState): TuiStore {
  let state = initial;
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };

  const store: TuiStore = {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    update: (patch) => {
      const next = typeof patch === "function" ? patch(state) : patch;
      if (unchanged(state, next)) return;
      state = { ...state, ...next };
      notify();
    },
    append: (lines, role) => {
      if (lines.length === 0) return;
      const added = spaced(state.transcript[state.transcript.length - 1], tag(lines, role));
      state = { ...state, transcript: [...state.transcript, ...added] };
      notify();
    },
  };

  return store;
}
