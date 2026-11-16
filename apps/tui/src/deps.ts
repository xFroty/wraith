import type {
  Agent,
  ApprovalHandler,
  CompactionPolicy,
  InboxQueue,
  McpServerStatus,
  ModelMessage,
  PermissionRule,
  ReasoningEffort,
  Session,
  SessionPermissions,
  SessionRecordInput,
  SessionStore,
  SubagentSnapshot,
  TaskRegistry,
  ToolDescriber,
} from "@wraith-ai/core";
import type { ColourDepth, ErrorHint } from "@wraith-ai/ui-kit";
import type { ApprovalMode, FrameMode, GlyphSet } from "./state";

/**
 * The shape the front end needs from whoever starts it, which the CLI satisfies
 * structurally. Declared here, not imported from `apps/cli`; the front end
 * depends only on `ink`, `react`, `@wraith-ai/core` and `@wraith-ai/ui-kit`.
 *
 * The TUI never assembles an agent: that needs the disk and the network, which
 * the CLI owns. `/model` and `Shift+Tab` build one again, since the model and
 * the classifier are chosen per build.
 */

/** The host's MCP servers, as `/mcp` sees them. They live as long as the process, not a build. */
export interface McpHandle {
  status(): readonly McpServerStatus[];
  subscribe(listener: () => void): () => void;
  reconnect(name: string): Promise<void>;
  /** The names a connected server's tools go by, as the model calls them. */
  tools(name: string): Promise<readonly string[]>;
  /**
   * Turns a server off or on for this project, or for the user outside one, and
   * answers with the file it wrote. The servers follow at once.
   */
  setEnabled(name: string, enabled: boolean): Promise<string>;
  /** A browser sign-in to a server that asks for one. Absent: only the terminal command can. */
  signIn?(name: string): Promise<SignInHandle>;
}

export interface TuiBuild {
  agent: Agent;
  /** Profile name or `provider:model`, as the user would type it. */
  modelRef: string;
  modelId: string;
  providerName: string;
  contextLimit?: number | undefined;
  /**
   * The compactor's thresholds, so the status bar measures against the point
   * where history is taken away, not the bare window. Handed over, never
   * rebuilt: two compositions of one policy disagree at the first change to it.
   */
  contextPolicy: CompactionPolicy;
  /**
   * Why this build has no classifier, when one could not be composed. Shown on
   * the card row that would have handed the decision over.
   */
  classifierProblem?: string | undefined;
  /**
   * How this build's tools describe their calls, which the transcript shows in
   * place of the arguments. Comes with the build: the set of tools can change.
   */
  tools: ToolDescriber;
  /** The effort this build sends, whoever chose it; absent is the provider's default. */
  effort?: string | undefined;
  /** Levels the catalog lists for this model; absent means it does not say. */
  efforts?: readonly string[] | undefined;
  /** Whether the catalog says the model reasons. `false` is said, never enforced. */
  reasons?: boolean | undefined;
  /** Releases the tool registry. A second build must close the first. */
  close(): Promise<void>;
}

/** One row of the `/model` search, from a profile or the catalog. */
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
   * The session this agent answers in, passed on every build rather than
   * captured once, since `/new` swaps it. The classifier's cache key is built
   * from it; one still keyed by the old id would route the judge under it.
   */
  session: Session;
  /** Profile name or `provider:model`; absent means the configured default. */
  model?: string;
  /**
   * Effort over the profile's, for this session (`/effort`).
   *
   * Absent and `provider-default` are different requests. Absent: nobody
   * chose, so the saved default applies. `provider-default`: no level on
   * purpose (`/effort default`, or a resumed session that ran without one),
   * so the saved default does not apply; the profile's own effort still does.
   */
  effort?: ReasoningEffort;
  /**
   * The permission mode, asked when a call needs deciding rather than passed as
   * a value. This is what lets `Shift+Tab` change it during a turn. A mode
   * passed as a value would need a new agent to change, and a new agent closes
   * the tool registry the running turn is using.
   */
  mode: () => ApprovalMode;
  /** Every mode this process can reach, decided at launch. */
  modes: readonly ApprovalMode[];
  /**
   * Permission settings this session has changed, read per call like the mode.
   * The card's "allow this command from now on" is answered mid-turn, so a rule
   * that needed a rebuild would let the next identical call ask again.
   */
  permissions: () => SessionPermissions;
  /** The last link of the approval chain: here, the card on screen. */
  human?: ApprovalHandler;
}

/**
 * Data, not a capability: imported from core rather than declared here.
 * The core owns the merge rule (`createLayeredPolicy`). A second declaration
 * would be a second place for that rule to drift.
 */
export type { SessionPermissions };

export interface SettingChange {
  /** Dotted settings path, e.g. `permissions.workspaceWrites`. */
  path: string;
  /** `undefined` removes the key, which is not the same as setting it null. */
  value: unknown;
  /**
   * Which file, as an intent rather than a path. It differs per setting: a
   * permission rule belongs to this repository, a preference to this person.
   *
   * `project` outside a project means the user's file. The host resolves it and
   * reports back the path it actually wrote.
   */
  layer: SettingLayer;
}

export type SettingLayer = "user" | "project";

/**
 * Writing settings. The disk is the host's, so the host supplies this handle.
 *
 * Absent means nothing here can persist anything; the rows that would write
 * say so rather than silently doing part of what they offer.
 */
export interface SettingsHandle {
  /**
   * What these settings are worth right now, merged across the layers.
   *
   * Asked each time the screen opens, not handed over once: a value written a
   * moment ago, here or in an editor, must come back changed, or the screen
   * shows the old value.
   */
  values(paths: readonly string[]): Promise<Record<string, unknown>>;
  /** Answers with the file it changed, which is what gets shown. */
  save(change: SettingChange): Promise<string>;
  /**
   * Appends a permission rule to the given layer's own list. Passing the merged
   * config instead would copy the team's rules into the personal file.
   */
  addRule(rule: PermissionRule, layer: SettingLayer): Promise<string>;
  /**
   * Stores a provider's API key. A key is not a setting: `setConfigValue`
   * refuses it, because the config files are shareable and the agent can read
   * the workspace. Returns the file written.
   */
  saveKey(provider: string, key: string): Promise<string>;
}

/** One provider, as the "connect a provider" list shows it. */
export interface ProviderStatus {
  name: string;
  type: string;
  /** Signs in with a browser instead of taking a key. */
  signsIn: boolean;
  /** Whether it can answer now. The host decides: it knows keys and sign-ins. */
  ready: boolean;
  /** False for a sign-in the config does not name yet; choosing it adds it. */
  configured: boolean;
}

/**
 * A sign-in under way. The browser, the port and the token are the host's;
 * this side shows the address and offers somewhere to paste one.
 */
export interface SignInHandle {
  url: string;
  /** False when nothing could listen for the browser: only a pasted address finishes it. */
  listening: boolean;
  /** Settles once the sign-in is stored and usable; fails with why it was not. */
  done: Promise<void>;
  /** May fail for an address that is not the answer; the sign-in then waits for another. */
  paste(address: string): void | Promise<void>;
  cancel(): void;
}

export interface EditorHandle {
  /**
   * Whether opening it needs the terminal to itself. The front end reads this
   * before `open`: the frame comes down around it only when true, since taking
   * the frame away for an editor that opens beside the app blanks the
   * conversation for nothing. The host decides, since it knows `$EDITOR`.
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
   * did. An OSC 52 sequence is a request the terminal never answers, so the
   * hint says "sent" rather than claiming the text arrived.
   */
  confirmed: boolean;
}

/**
 * The system clipboard. Reaching it takes child processes and the environment,
 * so the host provides it. It writes once per copy: two writers racing for one
 * clipboard is how a copy over RDP comes out empty.
 */
export interface ClipboardHandle {
  copy(text: string): Promise<CopyReceipt>;
  /** A terminal pastes text only, so an image is fetched from the system clipboard. */
  readImage?(): Promise<ClipboardImage>;
}

/** What reading an image off the clipboard came to. */
export type ClipboardImage =
  | { kind: "image"; bytes: Uint8Array }
  /** The clipboard holds something else, or nothing. */
  | { kind: "empty" }
  /** Nothing here can read it; `reason` says what would. */
  | { kind: "unavailable"; reason: string };

export interface TitleRequest {
  session: Session;
  messages: readonly ModelMessage[];
  /** Model the conversation is running, for `inherit` to resolve against. */
  inheritFrom: string;
}

export interface TuiDeps {
  /** Workspace root the agent acts in. */
  cwd: string;
  /** The same, as the top bar should show it — `~` collapsed by the host. */
  location: string;
  /** Which glyphs this terminal can be trusted with. The host decides. */
  glyphs: GlyphSet;
  /** Reported by the CLI, which is the only side that knows it. */
  version: string;
  /** Which frame to draw at startup; `/tui` changes it later. */
  mode: FrameMode;
  /**
   * Why the classic frame is drawing when the settings asked for the other
   * one. Shown by `/tui` with no argument and nowhere else, so it does not
   * repeat at every start.
   */
  frameFallback?: string;
  /**
   * Called once a frame has drawn: the only proof that the fullscreen frame
   * started. Ink refuses the alternate screen silently, so nothing before this
   * call tells a working viewport from a missing one.
   */
  onFrameReady?(mode: FrameMode): void;
  /** Whether to paint. The CLI has already weighed `NO_COLOR` and the TTY. */
  colour: boolean;
  /** How many colours the terminal shows; absent is the 16 every terminal has. */
  colourDepth?: ColourDepth | undefined;
  /**
   * Whether to take the wheel from the terminal. The CLI has already
   * weighed `tui.mouse` and `WRAITH_DISABLE_MOUSE`; this side only obeys.
   */
  mouse: boolean;
  /** Lines per wheel notch. No terminal reports it and it cannot be detected. */
  scrollSpeed: number;
  /** Whether releasing a drag copies it (`tui.copyOnSelect`). */
  copyOnSelect: boolean;
  /**
   * The key that hands a drag back to the terminal's own selection: `Shift`
   * almost everywhere, `Option` in iTerm2, `Fn` in Terminal.app. Named in the
   * hint after a copy. The host supplies it, since it knows the terminal.
   */
  nativeSelectKey: string;
  session: Session;
  store: SessionStore;
  /**
   * `--model`: what to start on instead of the default, and over what a resumed
   * session ran on. For this process only; it is never written down.
   */
  model?: string;
  /** Which handler answers permission questions when the run starts. */
  permission: ApprovalMode;
  /**
   * Every mode `Shift+Tab` may reach in this session, in cycle order.
   *
   * Decided by whoever started us and never widened here. `yolo` is in the set
   * only when a flag or the config file put it there, so a keystroke cannot
   * reach it.
   */
  modes: readonly ApprovalMode[];
  /**
   * What to do about an error, in the host's own commands; the core's message
   * names none. Absent means errors are shown as the core wrote them.
   */
  hint?: ErrorHint;
  buildAgent(request: BuildRequest): Promise<TuiBuild>;
  /** A fresh session for `/new`. The CLI owns what `meta.source` says. */
  newSession(): Promise<Session>;
  /** Called when `/resume` moves us to another session, so the host can follow. */
  onSession?(session: Session): void;
  /**
   * The session's inbox and background tasks. Made by the CLI, since the
   * registry writes logs to disk, and the same pair its builds give the tool
   * registry. Asked at the start, after `/new` and after `/resume`. Absent: no
   * background tasks, and lines typed mid-turn still steer.
   *
   * `subagents` is the agents the session's agent started, when it can start
   * any: asked for who is behind a permission question.
   */
  runtime?(session: Session): {
    inbox: InboxQueue;
    tasks: TaskRegistry;
    subagents?: { list(): SubagentSnapshot[] };
  };
  /**
   * A name for the session, written by a model after the first turn. Absent
   * means we do not title at all, which is what `session.autoTitle: false`
   * looks like from here.
   */
  titleRecords?(request: TitleRequest): Promise<SessionRecordInput[]>;
  /** Model profiles the config names, for `/model` with no argument. */
  modelProfiles: readonly string[];
  /**
   * Everything `/model` can search: profiles, then what the catalog lists for
   * each configured provider. The host supplies the catalog; absent means the
   * search offers the profiles alone.
   */
  models?(): readonly ModelOption[];
  /**
   * What a session was last running, so a resume carries on with it.
   * The host's, because telling a profile from a model takes the config.
   */
  resumeModel?(session: Session): ResumedModel;
  /**
   * Paths matching a prefix, for `@` completion. The CLI's job: this side may
   * not touch the disk. Absent means the menu never opens.
   */
  completePath?(prefix: string): Promise<readonly string[]>;
  /**
   * Runs a CLI command that only reports and hands back what it printed, so
   * `/tools` and `/doctor` are the same code as the commands.
   */
  report?(name: "tools" | "doctor", context: { yolo: boolean }): Promise<readonly string[]>;
  /**
   * The user's editor. The temporary file and `$EDITOR` belong to the CLI,
   * which supplies this. Absent means the reader says so rather than offering a
   * key that does nothing.
   */
  editor?: EditorHandle;
  /** Reading and writing the config files, for `/config` and the card. */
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
  /**
   * The bytes of a file a paste named, relative to `cwd`: a terminal pastes a
   * dragged file as its path. `undefined` when there is no such file. Absent:
   * a pasted path stays text.
   */
  readFile?(path: string): Promise<Uint8Array | undefined>;
  /** The MCP servers, for `/mcp`. Absent means none can be configured from here. */
  mcp?: McpHandle;
  /** Anything surprising about where the API key came from. */
  notices: readonly string[];
  /**
   * How long the composer must be quiet before a permission card may take the
   * keyboard, in milliseconds. Absent means a second.
   */
  approvalIdleMs?: number;

  /**
   * Where the frame is drawn and where keys come from. Absent means the real
   * terminal, which is every invocation that is not a test.
   *
   * Tests pass their own streams, which lets them run the real Ink tree.
   */
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}
