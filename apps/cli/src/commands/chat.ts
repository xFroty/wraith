import {
  CORE_VERSION,
  describeTools,
  explicitEffort,
  fileCredentialStore,
  resumeModel,
  type Session,
} from "@wraith-ai/core";
import { approvalModes } from "../approval";
import {
  buildAgent,
  openSession,
  openWorkspace,
  sessionMeta,
  sessionRuntime,
  titleRecords,
  type SessionRuntime,
} from "../assemble";
import { refreshInBackground } from "../capabilities";
import { createClipboard, processRunner } from "../clipboard";
import { completePath } from "../complete-path";
import { readPastedFile } from "../pasted-file";
import { editorHandle } from "../editor";
import { decideFrame, readFailures, recordAttempt, recordSuccess } from "../frame";
import { hintFor } from "../hints";
import { setHostConfigValue } from "../host-config";
import { type CliIO, writeLine } from "../io";
import { modelOptions } from "../model-options";
import { providerStatus } from "../provider-status";
import { sweepScratch } from "../roots";
import { settingsWriter } from "../settings";
import type { Scope } from "../trust";
import {
  displayPath,
  legacyConsole,
  nativeSelectKey,
  tmuxMouseNotice,
  underWsl,
} from "../terminal";
import { doctor } from "./doctor";
import { addSignInProvider, noBrowserHere, openBrowser } from "./login";
import { toolsList } from "./tools";

/**
 * `wraith chat` — the interactive front end.
 *
 * The TUI is imported dynamically, so a non-interactive invocation does not
 * load React and Ink. The bundler still includes them in the binary. The TUI
 * never reads the disk itself: this file alone knows that a chat session is
 * named "chat", that new sessions are created through the store, and that a
 * model may be named by a profile.
 */

export interface ChatOptions extends Scope {
  /**
   * Session-scoped overrides of `tui.mode`. `--classic` is the way out when the
   * frame fails before `/tui classic` can be typed. `--fullscreen` asks for
   * the frame again after a failed start stopped us offering it. Such a
   * session is not counted.
   */
  classic: boolean;
  fullscreen: boolean;
  /** Approve everything without asking anyone, for this session. */
  yolo: boolean;
  /** Start with the classifier in front of the human. */
  auto: boolean;
  /** Continue the newest `chat` session of this project. */
  continueSession: boolean;
  /** Continue this session; it has to exist. */
  sessionId?: string;
  /** Start on this model instead of the default or the session's own. Never saved. */
  model?: string;
  /**
   * Streams to draw on and read keys from. Absent means the real terminal,
   * which is every invocation `main.ts` makes. End-to-end tests pass them:
   * raw mode needs a tty, and a pty is a native dependency we do not have.
   */
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}

export async function chatCommand(io: CliIO, options: ChatOptions): Promise<number> {
  const { startTui } = await import("@wraith-ai/tui");

  const workspace = await openWorkspace({ cwd: options.cwd, project: options.project });

  // A missing session leaves as `session/not-found`; main maps the code to an
  // exit status, so this command never decides one for itself.
  const opened = await openSession(workspace.store, {
    source: "chat",
    place: workspace.paths,
    continueSession: options.continueSession,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  });

  // Which session to point at on the way out; `/new` moves it. A session
  // nobody can name afterwards is in practice lost.
  let current: Session = opened.session;

  // One inbox and task registry per session, made the first time anything asks
  // and replaced when the session changes. The front end closes the old one.
  let paired: { id: string; runtime: SessionRuntime } | undefined;
  const runtimeFor = (session: Session): SessionRuntime => {
    if (paired?.id !== session.id) paired = { id: session.id, runtime: sessionRuntime(workspace, session) };
    return paired.runtime;
  };

  // Started once the conversation is committed, so a stale catalog costs
  // nobody a wait.
  refreshInBackground(workspace.catalog);
  void sweepScratch();

  // Where the session starts and what `Shift+Tab` may reach, settled here and
  // never widened: a keystroke cannot reach `yolo` unless the flag adds it.
  const modes = approvalModes(workspace.config, {
    yolo: options.yolo,
    auto: options.auto,
    switchable: true,
  });

  const failures = await readFailures(workspace.paths, CORE_VERSION);
  const frame = decideFrame({
    config: workspace.config,
    classic: options.classic,
    fullscreen: options.fullscreen,
    interactive: (options.stdout ?? process.stdout).isTTY === true,
    failures,
  });
  if (frame.counted) await recordAttempt(workspace.paths, CORE_VERSION, failures);

  // The env switch is read here: the core may not read the environment. It
  // exists because taking the wheel takes the terminal's own selection with it.
  const mouse = workspace.config.tui.mouse && process.env.WRAITH_DISABLE_MOUSE !== "1";
  const tmuxNotice = mouse ? await tmuxMouseNotice() : undefined;
  const stdout = options.stdout ?? process.stdout;

  const code = await startTui({
    cwd: options.cwd,
    location: displayPath(options.cwd),
    // Legacy conhost substitutes no glyphs, and `TERM_PROGRAM`/`WT_SESSION`
    // are the only hint we get that something better is drawing.
    glyphs: legacyConsole() ? "ascii" : "unicode",
    version: CORE_VERSION,
    mode: frame.mode,
    ...(frame.fallback === undefined ? {} : { frameFallback: frame.fallback }),
    onFrameReady: (mode) => {
      // The counter is cleared when a frame draws, not when a process starts.
      if (mode === "fullscreen") void recordSuccess(workspace.paths, CORE_VERSION);
    },
    colour: io.colour,
    colourDepth: io.colourDepth,
    mouse,
    scrollSpeed: workspace.config.tui.scrollSpeed,
    copyOnSelect: workspace.config.tui.copyOnSelect,
    nativeSelectKey: nativeSelectKey(),
    session: opened.session,
    store: workspace.store,
    ...(options.model === undefined ? {} : { model: options.model }),
    permission: modes.initial,
    modes: modes.reachable,
    hint: hintFor,

    buildAgent: async (request) => {
      const built = await buildAgent(workspace, {
        session: request.session,
        // The same pair the front end gets from `runtime`, so its tasks report
        // into the inbox its conversation reads.
        tasks: runtimeFor(request.session).tasks,
        subagents: runtimeFor(request.session).subagents,
        // Passed through, not read: the agent consults it later, and reading
        // it here would put the mode back into the build.
        mode: request.mode,
        modes: request.modes,
        permissions: request.permissions,
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.effort === undefined ? {} : { reasoning: request.effort }),
        ...(request.human === undefined ? {} : { human: request.human }),
      });
      // Flattened, not passed through: `TuiBuild` is the TUI's own shape, and
      // `Model` would make `apps/tui` depend on a provider type.
      return {
        agent: built.agent,
        modelRef: built.resolved.ref,
        modelId: built.resolved.modelId,
        providerName: built.resolved.providerName,
        contextLimit: built.contextLimit,
        contextPolicy: built.contextPolicy,
        classifierProblem: built.classifierProblem,
        // Rebuilt with the agent: `/model` can change the tool set, and a stale
        // describer would name calls after tools this build lacks.
        tools: describeTools(built.tools.entries),
        effort: explicitEffort(built.resolved.settings.reasoning),
        efforts: built.resolved.info?.reasoningEfforts,
        reasons: built.resolved.info?.reasoning,
        close: built.close,
      };
    },

    models: () => modelOptions(workspace.config, workspace.capabilities),
    resumeModel: (session) => {
      const resumed = resumeModel(workspace.config, session);
      return {
        ...(resumed.model === undefined ? {} : { model: resumed.model }),
        ...(resumed.reasoning === undefined ? {} : { effort: resumed.reasoning }),
      };
    },

    newSession: async () => {
      current = await workspace.store.create({ meta: sessionMeta("chat", workspace.paths) });
      return current;
    },

    // `/resume` changes which session the exit line has to name.
    onSession: (session) => {
      current = session;
    },

    runtime: (session) => runtimeFor(session),

    titleRecords: (request) => titleRecords(workspace, request),
    modelProfiles: Object.keys(workspace.config.models),
    completePath: (prefix) => completePath(options.cwd, prefix),
    readFile: (path) => readPastedFile(options.cwd, path),

    report: async (name, context) => {
      const text =
        name === "tools"
          ? await toolsList({ cwd: options.cwd, project: options.project, yolo: context.yolo })
          : (await doctor({ cwd: options.cwd, project: options.project })).output;
      return text.split("\n");
    },
    // Resolved once, here: whether `$EDITOR` wants the terminal decides whether
    // the front end stands down for it, and that is the host's question.
    editor: editorHandle(workspace.config.tui.suspendOnEdit),
    settings: settingsWriter(
      workspace.paths,
      () => workspace.reload(),
      () => workspace.reloadCatalog(),
    ),
    providers: (only) =>
      providerStatus(
        workspace.config,
        workspace.registry,
        fileCredentialStore(workspace.paths.userOAuthDir),
        only,
      ),
    // The browser and the port are this side's; the front end shows the
    // address and waits. Same sign-in as `wraith login`.
    signIn: async (provider) => {
      const scope = { cwd: options.cwd, project: options.project };
      if ((await addSignInProvider(scope, provider)) !== undefined) await workspace.reloadCatalog();

      const signIn = await workspace.registry.signIn(provider);
      if (noBrowserHere(process.env, process.platform) === undefined) openBrowser(signIn.url);
      return {
        url: signIn.url,
        listening: signIn.listening,
        // Made again so the status the provider screen reads next is today's.
        done: signIn.done.then(() => void workspace.reload()),
        paste: signIn.complete,
        cancel: signIn.cancel,
      };
    },
    // OSC 52 goes to the same stream the frame is drawn on: it moves no cursor,
    // so it can sit between two frames without disturbing either.
    clipboard: createClipboard(
      { platform: process.platform, env: process.env, wsl: underWsl() },
      processRunner(stdout),
    ),
    // The servers live in the workspace, so `/mcp` sees what the builds use.
    mcp: {
      status: () => workspace.mcp.status(),
      subscribe: (listener) => workspace.mcp.subscribe(listener),
      reconnect: (name) => workspace.mcp.reconnect(name),
      tools: async (name) =>
        (await workspace.mcp.toolSource().list())
          .filter((tool) => tool.name.startsWith(`${name}__`))
          .map((tool) => `mcp__${tool.name}`),
      setEnabled: async (name, enabled) => {
        const file = await setHostConfigValue(workspace.paths, { path: `mcpServers.${name}.enabled`, value: enabled });
        workspace.reload();
        return file;
      },
      // As `wraith mcp login`: the page opens here unless nobody here could see it.
      signIn: async (name) => {
        const signIn = await workspace.mcp.signIn(name);
        if (noBrowserHere(process.env, process.platform) === undefined) openBrowser(signIn.url);
        return {
          url: signIn.url,
          listening: signIn.listening,
          done: signIn.done.then(() => undefined),
          paste: signIn.complete,
          cancel: signIn.cancel,
        };
      },
    },
    notices: tmuxNotice === undefined ? workspace.notices : [...workspace.notices, tmuxNotice],
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    ...(options.stdout === undefined ? {} : { stdout: options.stdout }),
  });
  await workspace.mcp.close();

  // Printed after the frame is gone, on stderr. Only a session that reached
  // the disk is named: an unsaved id would lead `--session` to "not found".
  const saved = (await workspace.store.list()).some((summary) => summary.id === current.id);
  if (saved) writeLine(io.err, `session ${current.id}`);
  return code;
}
