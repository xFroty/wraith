import type {
  ApprovalRequest,
  ApprovalResolution,
  CompactionPolicy,
  Session,
} from "@wraith-ai/core";
import { stripAnsi, type TableBlock } from "@wraith-ai/ui-kit";
import type { CompletionSpan } from "./completion";
import type { SessionPermissions } from "./deps";
import type { SelectRow } from "./select";
import type { Selection } from "./selection";

/**
 * Everything the application knows, kept deliberately outside React.
 *
 * The reason is not taste. Switching the renderer (§8.3.2) is `unmount()`
 * followed by `render()` with a different option, and anything living in
 * `useState` disappears at that moment — the conversation, the queue, the
 * permission mode, the half-typed line. Claude Code solved the same problem by
 * restarting the process and hand-carrying the state across, with a list of
 * things it cannot carry; we do not have to restart anything if the state never
 * entered the tree in the first place (§8.3).
 *
 * Components read it through `useSyncExternalStore`, so the store is the single
 * writer and the tree is a projection — the same relationship the session log
 * has with `Session`.
 */

export type TurnStatus = "idle" | "running";

// Lines arrive painted and anonymous, so the writer tags them on the way in —
// nothing downstream could recover this (§M7, step 9).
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
   * prompt's `❯ `. A selection never includes them (§8.3.5).
   */
  readonly lead?: number | undefined;
  /**
   * A row of a table, which the frame fits to the width it draws at rather than
   * wrapping (§8.1). `text` is the row at its natural width — what a search, a
   * copy and an editor get.
   */
  readonly table?: { readonly block: TableBlock; readonly row: number } | undefined;
}

/** Which glyphs the terminal can be trusted with — settled by the host (§4). */
export type GlyphSet = "unicode" | "ascii";

/**
 * Who answers a permission question: a person, the classifier first, or nobody
 * because everything is approved (§8.3.1). Its own type rather than the core's
 * `PermissionMode`: that one is a policy setting with a `deny` value, this one
 * is which handler sits in the chain.
 */
/**
 * Which of the two frames draws (§8.3.2). Named because it stops being a
 * start-up decision the moment `/tui` exists: the same value is a dependency,
 * a setting and a piece of runtime state.
 */
export type FrameMode = "fullscreen" | "classic";

export const FRAME_MODES: readonly FrameMode[] = ["fullscreen", "classic"];

export type ApprovalMode = "ask" | "auto" | "yolo";

/**
 * Every mode there is, in cycle order. What a given session may *reach* is a
 * subset settled at launch and carried in `TuiState.modes`.
 */
export const APPROVAL_MODES: readonly ApprovalMode[] = ["ask", "auto", "yolo"];

/**
 * `Shift+Tab` walks the reachable set and wraps.
 *
 * The set, not the constant above. `yolo` is in it only for a session started
 * with `--yolo` or a config file that says so, and testing for that here
 * instead would put the rule in the place where the next person editing the
 * cycle would not look (§8.3.1).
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
 * A list open over the composer. `modal` is the whole difference between the
 * picker (keys are the list's) and a completion (keys go on typing, rows are
 * recomputed from the result).
 */
export interface Overlay {
  kind:
    | "sessions"
    | "commands"
    | "paths"
    | "models"
    | "efforts"
    | "settings"
    | "values"
    | "providers"
    | "provider-types";
  /** A heading over the rows. Pickers have one; completions do not need it. */
  title?: string | undefined;
  rows: readonly SelectRow<string>[];
  index: number;
  modal: boolean;
  /** Completions only: the span of the draft an accepted row replaces. */
  span?: CompletionSpan | undefined;
  /**
   * What the rows are about, when the list alone does not say — the settings
   * path a value list belongs to, and the section a settings list was filtered
   * by, so `Esc` from the values goes back to the list it came from.
   */
  subject?: string | undefined;
}

/**
 * A single value being typed, outside the composer.
 *
 * Outside on purpose, and for one reason that is not tidiness: an API key typed
 * into the composer would land in `draft`, in the prompt history `↑` walks, and
 * in the transcript that `[` writes to the terminal's scrollback and `e` hands
 * to `$EDITOR` (§5.14). None of those can hold a secret, and none of them would
 * have been written with one in mind.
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
 * The alternate screen has no `Ctrl+F` and no terminal scrollback, so old lines
 * are reachable only through something we draw ourselves (§8.3.2).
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
 * Work that cannot happen while Ink holds the screen: writing the conversation
 * where the terminal's own scrollback keeps it, and handing it to `$EDITOR`.
 * `startTui` performs these between unmounting the tree and drawing it again.
 */
/**
 * `repaint` asks for nothing to be done in the gap at all — the point is the
 * gap. ConPTY keeps fragments of an old frame when a new one is written by
 * moving the cursor rather than by clearing, and Ink's own `clear()` cannot
 * undo that: it deliberately re-syncs so the next render writes nothing. Taking
 * the tree down and putting it back up leaves the alternate screen and comes
 * back to a fresh one, which is the same cure a resize is (§8.3.2).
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
  resolve(resolution: ApprovalResolution): void;
}

export interface ModelIdentity {
  /** Profile name or `provider:model`, as the user would type it. */
  ref: string;
  id: string;
  provider: string;
  /** The effort the next turn sends; absent is the provider's default (§5.9.1). */
  effort?: string | undefined;
}

/** How the model reads in the chrome: the id, and the effort when one is set. */
export function modelCaption(model: ModelIdentity): string {
  const id = `${model.provider}:${model.id}`;
  return model.effort === undefined ? id : `${id} · ${model.effort}`;
}

export interface TuiState {
  session: Session;
  /**
   * Finished lines, already on screen. It grows and is never recomputed: a
   * settled markdown block that re-renders is the flicker the block split in
   * `ui-kit` exists to remove (§8.1).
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
  /** What the host says this terminal can draw. Fixed for the process. */
  glyphs: GlyphSet;
  /** The directory the agent works in, for the top bar. */
  cwd: string;
  /** Prompts typed during a turn. They start the next one (§8.3.1, rule 2). */
  queue: string[];
  status: TurnStatus;
  permission: ApprovalMode;
  /**
   * Modes `Shift+Tab` may reach in this session, in cycle order. Fixed at
   * launch and never widened from in here (§8.3.1).
   */
  modes: readonly ApprovalMode[];
  /**
   * Permission settings this session has changed, over what the file says
   * (§8.2.3).
   *
   * Replaced wholesale rather than edited in place, and that is load-bearing:
   * the builder memoises the composed policy on this object's identity, so a
   * mutated one would keep handing out yesterday's verdicts.
   */
  permissions: SessionPermissions;
  /**
   * Why this session has no classifier, when it could have had one. Kept so the
   * card row that would hand the decision over can say why it cannot, the way
   * `frameFallback` keeps the reason a frame is not the one that was asked for.
   */
  classifierProblem?: string | undefined;
  /**
   * What the session has cost, in micro-dollars, as the store projects it.
   * Never summed here — a status bar that adds up runs is a second place
   * computing the same number (§8.3.1, rule 3).
   */
  costMicros?: number | undefined;
  /** The name the log has for this session, refreshed after every turn (§5.7). */
  title?: string | undefined;
  contextLimit?: number | undefined;
  /**
   * Thresholds the context meter measures against. Carried in the state rather
   * than recomputed by the bar, so the bar and the compactor cannot disagree
   * about when the window is full (§5.16.6).
   */
  contextPolicy?: CompactionPolicy | undefined;
  /**
   * Input tokens the last request reported — the meter's numerator. One
   * remembered number, not a running total: the window holds a conversation,
   * not the sum of every conversation so far.
   */
  lastInputTokens?: number | undefined;
  approval?: OpenApproval | undefined;
  /**
   * Which row of the open card the cursor sits on.
   *
   * Out here rather than in the component for the reason everything else is out
   * here: `/tui` unmounts the tree and mounts it again, and a card open at that
   * moment must not lose the answer somebody was in the middle of choosing
   * (§8.3). Reset wherever the card is cleared, or the next question opens with
   * the cursor resting on the most permissive row anybody last used.
   */
  approvalChoice: number;
  /** The picker or completion menu on screen. Never open alongside a card. */
  overlay?: Overlay | undefined;
  /** A value being typed outside the composer — a name, a URL, a key. Modal. */
  entry?: Entry | undefined;
  /** The transcript reader, when it has the frame. Never open beside a card. */
  viewer?: Viewer | undefined;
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
   * The composer, which lives here for the same reason as everything else: a
   * frame switch must not eat a half-written prompt, and `Ctrl+C` clears it
   * from outside the component that draws it (§8.3.1).
   */
  draft: string;
  cursor: number;
  /** Prompts submitted this session, oldest first; `↑` walks back through them. */
  history: string[];
  /** Where `↑` has walked to. Absent means the draft is the user's own text. */
  historyIndex?: number | undefined;

  /**
   * How far the fullscreen viewport has been scrolled up, counted in rows from
   * the bottom. Zero means following, which is why it is the default and why a
   * growing transcript needs no recalculation to stay on screen (§8.3.2).
   *
   * Meaningless in the classic frame, where the terminal scrolls — but it lives
   * here rather than in the frame, because `/tui` swaps frames without losing
   * anything else and this must not be the exception.
   */
  scroll: number;
  /** Which frame is drawing right now. */
  frame: FrameMode;
  /**
   * A frame the user asked for and has not got yet. Switching means unmounting
   * the tree and mounting it again with the other alternate-screen setting —
   * Ink says that outright — so the request has to survive the gap, which is
   * exactly why the state was never allowed inside the tree (§8.3).
   */
  frameRequest?: FrameMode | undefined;
  /**
   * Why the classic frame is drawing when fullscreen was asked for. Kept so
   * `/tui` with no argument can answer it: Claude Code falls back silently and
   * the only way to find out is to ask, which is the part worth copying.
   */
  frameFallback?: string | undefined;
  /**
   * Set by the frame once Ink has laid it out — which, for the fullscreen one,
   * is the moment the alternate screen demonstrably works. Nothing earlier
   * distinguishes that from Ink having ignored the request.
   */
  frameReady?: boolean | undefined;
  /**
   * What the fullscreen frame measured on the last pass: the viewport's height
   * and the furthest `scroll` can usefully go. Reported by the frame rather
   * than computed by the keys, because only the frame knows how many rows the
   * layout gave it once a card is open.
   */
  viewportRows?: number | undefined;
  maxScroll?: number | undefined;

  /**
   * Text chosen with the mouse, held as places in the text rather than on the
   * screen — which is what lets it survive scrolling and a transcript that goes
   * on growing underneath it (§8.3.5).
   */
  selection?: Selection | undefined;
  /**
   * Text chosen with the mouse in the composer, as offsets into `draft`. Its
   * own field rather than a kind of `selection`: the draft is not a transcript
   * line, and it changes under the next key anyway, which clears this.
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
 * Whether a patch would leave the state exactly as it is.
 *
 * Cheap to ask and expensive not to: a notification costs a React pass, a Yoga
 * layout of the whole tree and — in the fullscreen frame — a repainted screen,
 * and several of the commonest keys produce no change at all. `backspace` on an
 * empty composer returns the same `{draft, cursor}` by design (`composer.ts`),
 * an arrow at the end of the line returns the same cursor, and the wheel clamps
 * to the same offset for as long as somebody keeps turning it at the bottom of
 * the transcript. Held down, each of those was buying a full frame to draw
 * precisely what was already on screen.
 *
 * `Object.is` rather than a deep compare: everything the store holds is either
 * a primitive or an array the writer replaces wholesale, so identity is the
 * right question, and a deep compare over the transcript would cost more than
 * the frame it saves.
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
 * and anything else — the spacing Claude Code draws, so a long turn reads as
 * blocks rather than one wall. Lines of one kind stay packed: a run of tool
 * calls is one block, and so is one answer.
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
