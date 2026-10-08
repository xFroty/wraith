import {
  AgentError,
  CORE_VERSION,
  describeTools,
  explicitEffort,
  resumeModel,
  type Session,
} from "@wraith-ai/core";
import { approvalModes } from "../approval";
import { buildAgent, openSession, openWorkspace, sessionMeta, titleRecords } from "../assemble";
import { refreshInBackground } from "../capabilities";
import { createClipboard, processRunner } from "../clipboard";
import { completePath } from "../complete-path";
import { editorHandle } from "../editor";
import { decideFrame, readFailures, recordAttempt, recordSuccess } from "../frame";
import { hintFor } from "../hints";
import { type CliIO, writeLine } from "../io";
import { modelOptions } from "../model-options";
import { fileCredentialStore } from "../oauth-store";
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
import { addSignInProvider, openBrowser, startSignIn } from "./login";
import { toolsList } from "./tools";

/**
 * `wraith chat` — the interactive front end.
 *
 * The import is dynamic on purpose: React and Ink are the heaviest thing in the
 * binary, and every non-interactive invocation would pay for them at startup if
 * this module named them at the top (§4, §8.2). The bundler still pulls them in
 * statically, which is what the M6 smoke test checks (§13, risk 6).
 *
 * Everything below the import is assembly. The TUI declares the shape it needs
 * and never reaches for the disk itself, so this is the only place that knows
 * a chat session is called "chat", that a new one is created through the store,
 * and that a model may be named by a profile (§8.3).
 */

export interface ChatOptions extends Scope {
  /**
   * Session-scoped overrides of `tui.mode`. `--classic` exists because the
   * frame is the one thing that can fail before there is any way to type
   * `/tui classic`: a terminal that mishandles the alternate screen needs an
   * escape hatch on the command line. `--fullscreen` is the other half — it
   * asks for the frame again after a failed start stopped us offering it, and
   * such a session is not counted (§8.3.2).
   */
  classic: boolean;
  fullscreen: boolean;
  /** Approve everything without asking anyone, for this session. */
  yolo: boolean;
  /** Start with the classifier in front of the human (§5.13). */
  auto: boolean;
  /** Continue the newest `chat` session of this project. */
  continueSession: boolean;
  /** Continue this session; it has to exist. */
  sessionId?: string;
  /** Start on this model instead of the default or the session's own. Never saved. */
  model?: string;
  /**
   * Streams to draw on and read keys from. Absent means the real terminal,
   * which is every invocation `main.ts` makes.
   *
   * The seam exists so an end-to-end test can drive the real command rather
   * than reassemble its wiring — the same decision as `TuiDeps.stdin`, and for
   * the same reason: raw mode needs a tty, and a pty is a native dependency we
   * do not have here (§M7, step 6).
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

  // Which session to point at on the way out. `/new` moves it, and a session
  // nobody can name afterwards is in practice lost (§8.2.2).
  let current: Session = opened.session;

  // Started once the conversation is committed, so a stale catalog costs
  // nobody a wait.
  refreshInBackground(workspace.catalog);
  void sweepScratch();

  // Where the session starts and what `Shift+Tab` may reach — both settled here
  // and never widened afterwards, which is the whole of the `yolo` rule: the
  // flag adds it to the set, so no keystroke can arrive at it (§8.3.1).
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

  // The env switch is read here because the core may not (§4), and it exists
  // because taking the wheel takes the terminal's own selection with it — the
  // first person working over ssh needs an answer other than "sorry".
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
      // Proof, not optimism: the counter is cleared by a frame that drew, not
      // by a process that started (§8.3.2).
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
        // Passed through, not read: the front end is asking us to build an
        // agent that will consult it later, and reading it here would put the
        // mode back into the build (§8.3.1, rule 6).
        mode: request.mode,
        modes: request.modes,
        permissions: request.permissions,
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.effort === undefined ? {} : { reasoning: request.effort }),
        ...(request.human === undefined ? {} : { human: request.human }),
      });
      // Flattened rather than passed through: `TuiBuild` is the TUI's own
      // shape, and handing it `ResolvedModel` would make `apps/tui` depend on
      // a provider type it has no use for (§4).
      return {
        agent: built.agent,
        modelRef: built.resolved.ref,
        modelId: built.resolved.modelId,
        providerName: built.resolved.providerName,
        contextLimit: built.contextLimit,
        contextPolicy: built.contextPolicy,
        classifierProblem: built.classifierProblem,
        // Rebuilt with the agent on purpose: `/model` can bring a different set
        // of tools, and a describer outliving its registry would name calls
        // after tools this build no longer has (§8.1).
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

    titleRecords: (request) => titleRecords(workspace, request),
    modelProfiles: Object.keys(workspace.config.models),
    completePath: (prefix) => completePath(options.cwd, prefix),

    report: async (name, context) => {
      const text =
        name === "tools"
          ? await toolsList({ cwd: options.cwd, project: options.project, yolo: context.yolo })
          : (await doctor({ cwd: options.cwd, project: options.project })).output;
      return text.split("\n");
    },
    // Resolved once, here: whether `$EDITOR` wants the terminal decides whether
    // the front end stands down for it, and that is the host's question (§4).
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
    // The browser and the port are this side's (§4); the front end shows the
    // address and waits. Same sign-in as `wraith login`, with one more caller.
    signIn: async (provider) => {
      const scope = { cwd: options.cwd, project: options.project };
      if ((await addSignInProvider(scope, provider)) !== undefined) await workspace.reloadCatalog();

      const method = await workspace.registry.oauthMethod(provider);
      if (method === undefined) {
        throw new AgentError("config/invalid", `"${provider}" takes an API key, not a sign-in.`);
      }
      const signIn = await startSignIn(provider, method, workspace.paths.userOAuthDir);
      openBrowser(signIn.url);
      return {
        url: signIn.url,
        listening: signIn.listening,
        // Made again so the status the provider screen reads next is today's.
        done: signIn.done.then(() => void workspace.reload()),
        paste: signIn.paste,
        cancel: signIn.cancel,
      };
    },
    // OSC 52 goes to the same stream the frame is drawn on: it moves no cursor,
    // so it can sit between two frames without disturbing either.
    clipboard: createClipboard(
      { platform: process.platform, env: process.env, wsl: underWsl() },
      processRunner(stdout),
    ),
    notices: tmuxNotice === undefined ? workspace.notices : [...workspace.notices, tmuxNotice],
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    ...(options.stdout === undefined ? {} : { stdout: options.stdout }),
  });

  // On stderr, after the frame is gone: the id is what a person types to come
  // back, and stdout may be redirected somewhere they will not look. Only for a
  // session that reached the disk — one nobody wrote in never did, and its id
  // would lead `--session` to "not found" (§5.7).
  const saved = (await workspace.store.list()).some((summary) => summary.id === current.id);
  if (saved) writeLine(io.err, `session ${current.id}`);
  return code;
}
