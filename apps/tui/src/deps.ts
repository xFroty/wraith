import type {
  Agent,
  ApprovalHandler,
  CompactionPolicy,
  ModelMessage,
  PermissionRule,
  ReasoningEffort,
  Session,
  SessionPermissions,
  SessionRecordInput,
  SessionStore,
  ToolDescriber,
} from "@wraith-ai/core";
import type { ColourDepth, ErrorHint } from "@wraith-ai/ui-kit";
import type { ApprovalMode, FrameMode, GlyphSet } from "./state";

/**
 * What the front end needs from whoever starts it — declared here, not imported
 * from `apps/cli`.
 *
 * §4 puts `apps/tui` on `ink`, `react`, `@wraith-ai/core` and
 * `@wraith-ai/ui-kit`, and on nothing from the other application. So the TUI
 * states the shape it needs and the CLI satisfies it structurally; `Workspace`
 * and `Build` from `assemble.ts` fit without either side importing the other.
 *
 * The important half is `buildAgent`. The TUI never assembles an agent: that
 * needs the disk and the network, which belong to the CLI (§8.3). But it does
 * need one built *again* — `/model` and `Shift+Tab` both change something the
 * agent was made with, and the model, the classifier and the compactor are tied
 * to the session through `cacheKey` (§5.12).
 */

export interface TuiBuild {
  agent: Agent;
  /** Profile name or `provider:model`, as the user would type it. */
  modelRef: string;
  modelId: string;
  providerName: string;
  contextLimit?: number | undefined;
  /**
   * The compactor's own thresholds, so the status bar measures against the
   * point where history is taken away rather than against the bare window
   * (§5.16.6). Handed over rather than rebuilt here: two compositions of one
   * policy disagree at the first change to it.
   */
  contextPolicy: CompactionPolicy;
  /**
   * Why this build has no classifier, when one could have been composed and
   * could not be. Shown on the card row that would have handed the decision
   * over, because an option that silently does nothing is worse than one that
   * says why it cannot (§5.10.1).
   */
  classifierProblem?: string | undefined;
  /**
   * How this build's tools describe their own calls, so the transcript shows
   * `grep(TODO in src)` instead of the arguments (§8.1). Comes with the build
   * because the set of tools can change with it.
   */
  tools: ToolDescriber;
  /** The effort this build sends, whoever chose it; absent is the provider's default. */
  effort?: string | undefined;
  /** Levels the catalog lists for this model; absent means it does not say (§5.9.1). */
  efforts?: readonly string[] | undefined;
  /** Whether the catalog says the model reasons. `false` is said, never enforced. */
  reasons?: boolean | undefined;
  /** Releases the tool registry. A second build must close the first. */
  close(): Promise<void>;
}

/** One row of the `/model` search, from a profile or the catalog (§5.9.1). */
export interface ModelOption {
  /** What `/model` takes: a profile name or `provider:model`. */
  ref: string;
  /** A profile, which is listed first: somebody named it on purpose. */
  profile?: boolean;
  /** What people call it, when the catalog says. */
  name?: string | undefined;
  contextLimit?: number | undefined;
  /** USD per million tokens. */
  inputPrice?: number | undefined;
  outputPrice?: number | undefined;
  efforts?: readonly string[] | undefined;
  /** "2026-07-14"; newest first when nothing is typed. */
  releaseDate?: string | undefined;
}

/** What a resumed session was running, as a `BuildRequest` takes it. */
export interface ResumedModel {
  model?: string;
  effort?: ReasoningEffort;
}

export interface BuildRequest {
  /**
   * The session this agent answers in. Passed on every build rather than
   * captured once: `/new` swaps the session, and an agent still routing on the
   * old `cacheKey` would send every request of the new conversation to a
   * provider that has never seen its prefix (§5.12).
   */
  session: Session;
  /** Profile name or `provider:model`; absent means the configured default. */
  model?: string;
  /**
   * Effort over the profile's, for this session (`/effort`, §5.9.1).
   *
   * Absent and `provider-default` are different requests. Absent: nobody
   * chose, so the saved default applies. `provider-default`: no level on
   * purpose — `/effort default`, or a resumed session that ran without one —
   * so the saved default does not apply; the profile's own effort still does.
   */
  effort?: ReasoningEffort;
  /**
   * The permission mode, asked when a call needs deciding rather than passed as
   * a value (§8.3.1, rule 6).
   *
   * This is what makes `Shift+Tab` work during a turn. A mode handed over as a
   * value would have to be handed over again to change, and handing over
   * another agent means closing this one — with its tool registry, which the
   * running turn is in the middle of using.
   */
  mode: () => ApprovalMode;
  /** Every mode this process can reach, decided at launch (§8.3.1). */
  modes: readonly ApprovalMode[];
  /**
   * Permission settings this session has changed, asked per call like the mode
   * (§8.2.3).
   *
   * Late for the same reason, and then for a sharper one: the card's "allow
   * this command from now on" is answered while a turn runs, and a rule that
   * needed a rebuild to take effect would let the next identical call ask
   * again — the one promise this row exists to keep.
   */
  permissions: () => SessionPermissions;
  /** The last link of the approval chain — here, the card on screen (§5.13). */
  human?: ApprovalHandler;
}

/**
 * Imported rather than declared, unlike the rest of this file.
 *
 * The shapes here are *capabilities* the host promises, so the TUI states them
 * and `apps/cli` satisfies them structurally (§4). This one is not a capability
 * — it is data, and the core owns both the data and the rule for merging it
 * (`createLayeredPolicy`). A second declaration of it would be a second place
 * for the rule to drift away from.
 */
export type { SessionPermissions };

export interface SettingChange {
  /** Dotted settings path, e.g. `permissions.workspaceWrites`. */
  path: string;
  /** `undefined` removes the key, which is not the same as setting it null. */
  value: unknown;
  /**
   * Which file, as an intent rather than a path. The answer differs per
   * setting: a permission rule is about this repository, a preference is about
   * this person (§5.10.2, rule 2).
   *
   * `project` outside a project means the user's file — resolved by the host,
   * which is the side that knows whether there is one, and reported back as the
   * path it actually wrote.
   */
  layer: SettingLayer;
}

export type SettingLayer = "user" | "project";

/**
 * Writing settings, which is the disk and therefore the host's (§4).
 *
 * Absent means nothing here can persist anything — and the rows that would
 * have written say so rather than silently doing half of what they offer.
 */
export interface SettingsHandle {
  /**
   * What these settings are worth right now, merged across the layers.
   *
   * Asked each time the screen opens rather than handed over once: a value
   * written a moment ago — here or in an editor — has to come back changed, or
   * the screen shows the answer to a question nobody asked any more.
   */
  values(paths: readonly string[]): Promise<Record<string, unknown>>;
  /** Answers with the file it changed, which is what gets shown. */
  save(change: SettingChange): Promise<string>;
  /**
   * Appends a permission rule to the file's own list.
   *
   * Its own call rather than `save` with an array, because building that array
   * means reading the layer — and a caller that reached for the merged config
   * instead would copy the team's rules into the personal file.
   */
  addRule(rule: PermissionRule, layer: SettingLayer): Promise<string>;
  /**
   * A provider's API key, which is not a setting and never goes near one.
   *
   * Its own call because its own file: `setConfigValue` refuses a key outright,
   * since the config files are the shareable ones and the workspace is what the
   * agent can read (§5.14). Answers with the file, like the others.
   */
  saveKey(provider: string, key: string): Promise<string>;
}

/** One provider, as the "connect a provider" list shows it (§5.9.1). */
export interface ProviderStatus {
  name: string;
  type: string;
  /** Signs in with a browser instead of taking a key (§5.17). */
  signsIn: boolean;
  /** Whether it can answer now. The host decides: it knows keys and sign-ins. */
  ready: boolean;
  /** False for a sign-in the config does not name yet; choosing it adds it. */
  configured: boolean;
}

/**
 * A sign-in under way. The browser, the port and the token are the host's (§4);
 * this side shows the address and offers somewhere to paste one.
 */
export interface SignInHandle {
  url: string;
  /** False when nothing could listen for the browser: only a pasted address finishes it. */
  listening: boolean;
  /** Settles once the sign-in is stored and usable; fails with why it was not. */
  done: Promise<void>;
  paste(address: string): void;
  cancel(): void;
}

export interface EditorHandle {
  /**
   * Whether opening it needs the terminal to itself.
   *
   * The front end has to know *before* it acts: `vim` wants the screen, so the
   * tree comes down and goes back up around it, while Notepad opens beside us
   * and taking the frame away for it blanks the conversation for nothing. Who
   * decides is the host — it is the side that knows what `$EDITOR` says.
   */
  needsTerminal: boolean;
  open(text: string): Promise<void>;
}

/** How a copy went, as the hint under the composer reports it. */
export interface CopyReceipt {
  /** The route that carried it, named for a person: `PowerShell`, `OSC 52`. */
  via: string;
  /**
   * Whether anything confirmed the write. A native tool that exited cleanly
   * did; an OSC 52 sequence is a request the terminal never answers, so the
   * hint says "sent" rather than claiming the text arrived (§8.3.5).
   */
  confirmed: boolean;
}

/**
 * The system clipboard — child processes and the environment, so the host's
 * (§4). It writes once per copy: two writers racing for one clipboard is how a
 * copy over RDP comes out empty (§8.3.5).
 */
export interface ClipboardHandle {
  copy(text: string): Promise<CopyReceipt>;
}

export interface TitleRequest {
  session: Session;
  messages: readonly ModelMessage[];
  /** Model the conversation is running, for `inherit` to resolve against. */
  inheritFrom: string;
}

export interface TuiDeps {
  /** Workspace root the agent acts in. */
  cwd: string;
  /** The same, as the top bar should show it — `~` collapsed by the host (§4). */
  location: string;
  /** Which glyphs this terminal can be trusted with. The host decides (§4). */
  glyphs: GlyphSet;
  /** Reported by the CLI, which is the only side that knows it. */
  version: string;
  /** Which frame to draw at startup; `/tui` changes it later (§8.3.2). */
  mode: FrameMode;
  /**
   * Why the classic frame is drawing when the settings asked for the other
   * one. Shown by `/tui` with no argument and nowhere else: a fallback that
   * announces itself every session becomes noise, and one that never can be
   * asked about becomes a mystery (§8.3.2).
   */
  frameFallback?: string;
  /**
   * Called once a frame has actually drawn. The only proof that the fullscreen
   * frame started: Ink refuses the alternate screen in silence, so nothing
   * before this point distinguishes a working viewport from a missing one.
   */
  onFrameReady?(mode: FrameMode): void;
  /** Whether to paint. The CLI has already weighed `NO_COLOR` and the TTY. */
  colour: boolean;
  /** How many colours the terminal shows; absent is the 16 every terminal has (§8.1). */
  colourDepth?: ColourDepth | undefined;
  /**
   * Whether to take the wheel from the terminal (§8.3.3). The CLI has already
   * weighed `tui.mouse` and `WRAITH_DISABLE_MOUSE`; this side only obeys.
   */
  mouse: boolean;
  /** Lines per wheel notch. No terminal reports it and it cannot be detected. */
  scrollSpeed: number;
  /** Whether releasing a drag copies it (`tui.copyOnSelect`, §8.3.5). */
  copyOnSelect: boolean;
  /**
   * The key that hands a drag back to the terminal's own selection — `Shift`
   * almost everywhere, `Option` in iTerm2, `Fn` in Terminal.app. Named in the
   * hint after a copy, because an escape hatch nobody can see is the complaint
   * Claude Code keeps receiving. The host knows the terminal; this side does not.
   */
  nativeSelectKey: string;
  session: Session;
  store: SessionStore;
  /**
   * `--model`: what to start on instead of the default, and over what a resumed
   * session ran on. For this process only — it is never written down (§5.9.1).
   */
  model?: string;
  /** Which handler answers permission questions when the run starts (§8.3.1). */
  permission: ApprovalMode;
  /**
   * Every mode `Shift+Tab` may reach in this session, in cycle order.
   *
   * Decided by whoever started us and never widened here: `yolo` is in the set
   * only when a flag or the config file put it there, which is the whole reason
   * a keystroke cannot arrive at it (§8.3.1).
   */
  modes: readonly ApprovalMode[];
  /**
   * What to do about an error, in the host's own commands; the core's message
   * names none. Absent means errors are shown as the core wrote them.
   */
  hint?: ErrorHint;
  buildAgent(request: BuildRequest): Promise<TuiBuild>;
  /** A fresh session for `/new`. The CLI owns what `meta.source` says (§8.2.2). */
  newSession(): Promise<Session>;
  /** Called when `/resume` moves us to another session, so the host can follow. */
  onSession?(session: Session): void;
  /**
   * A name for the session, written by a model after the first turn. Absent
   * means we do not title at all, which is what `session.autoTitle: false`
   * looks like from here (§5.7).
   */
  titleRecords?(request: TitleRequest): Promise<SessionRecordInput[]>;
  /** Model profiles the config names, for `/model` with no argument. */
  modelProfiles: readonly string[];
  /**
   * Everything `/model` can search: profiles, then what the catalog lists for
   * each configured provider. The catalog is the host's — it came off the disk
   * — and absent means the search offers the profiles alone.
   */
  models?(): readonly ModelOption[];
  /**
   * What a session was last running, so a resume carries on with it (§5.9.1).
   * The host's, because telling a profile from a model takes the config.
   */
  resumeModel?(session: Session): ResumedModel;
  /**
   * Paths matching a prefix, for `@` completion. The CLI's job: this side may
   * not touch the disk (§4). Absent means the menu never opens.
   */
  completePath?(prefix: string): Promise<readonly string[]>;
  /**
   * Runs a CLI command that only reports and hands back what it printed, so
   * `/tools` and `/doctor` are the same code as the commands (§8.3.4).
   */
  report?(name: "tools" | "doctor", context: { yolo: boolean }): Promise<readonly string[]>;
  /**
   * The user's editor. A temporary file and `$EDITOR` are the disk and the
   * environment, both of which belong to the CLI (§4); absent means the reader
   * says so rather than offering a key that does nothing.
   */
  editor?: EditorHandle;
  /** Reading and writing the config files, for `/config` and the card (§8.2.3). */
  settings?: SettingsHandle;
  /**
   * Which providers have what they need to answer — a key, a stored sign-in,
   * or nothing to need. Asked at a start, about the model's own provider
   * (`only`), and for every provider when the provider screen opens. Absent
   * means the host cannot say, and the front end goes straight to the models.
   */
  providers?(only?: string): Promise<readonly ProviderStatus[]>;
  /**
   * Starts a browser sign-in for a provider, adding it to the config when it
   * is not there yet. Absent means a terminal has to do it (`wraith login`).
   */
  signIn?(provider: string): Promise<SignInHandle>;
  /** Where a selection and `/copy` go. Absent means the hint says so instead. */
  clipboard?: ClipboardHandle;
  /** Anything surprising about where the API key came from (§5.14). */
  notices: readonly string[];
  /**
   * How long the composer must be quiet before a permission card may take the
   * keyboard, in milliseconds. Absent means a second, as in Codex (§M7.6, point 8).
   */
  approvalIdleMs?: number;

  /**
   * Where the frame is drawn and where keys come from. Absent means the real
   * terminal, which is every invocation that is not a test.
   *
   * This is a widening of the contract and it was a decision, not an oversight
   * (§M7, step 6): `useInput` needs raw mode, so an end-to-end test either
   * spawns a pty — a native dependency we do not have on Windows — or is handed
   * the streams. The second costs one optional field and buys a test that runs
   * the real Ink tree, the real loop and the real SDK.
   */
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}
