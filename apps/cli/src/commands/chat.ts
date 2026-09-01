import { CORE_VERSION, type Session } from "@wraith-ai/core";
import { buildAgent, openSession, openWorkspace, titleRecords } from "../assemble";
import { refreshInBackground } from "../capabilities";
import { type CliIO, writeLine } from "../io";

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

export interface ChatOptions {
  cwd: string;
  /**
   * Session-scoped override of `tui.mode`. It exists because the frame is the
   * one thing that can fail before there is any way to type `/tui classic`:
   * a terminal that mishandles the alternate screen needs an escape hatch on
   * the command line (§8.3.2).
   */
  classic: boolean;
  /** Approve everything without asking anyone, for this session. */
  yolo: boolean;
  /** Start with the classifier in front of the human (§5.13). */
  auto: boolean;
  /** Continue the newest `chat` session of this project. */
  continueSession: boolean;
  /** Continue this session; it has to exist. */
  sessionId?: string;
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

  const workspace = await openWorkspace({ cwd: options.cwd });

  // A missing session leaves as `session/not-found`; main maps the code to an
  // exit status, so this command never decides one for itself.
  const opened = await openSession(workspace.store, {
    source: "chat",
    continueSession: options.continueSession,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  });

  // Which session to point at on the way out. `/new` moves it, and a session
  // nobody can name afterwards is in practice lost (§8.2.2).
  let current: Session = opened.session;

  // Started once the conversation is committed, so a stale catalog costs
  // nobody a wait.
  refreshInBackground(workspace.catalog);

  const code = await startTui({
    cwd: options.cwd,
    version: CORE_VERSION,
    mode: options.classic ? "classic" : "fullscreen",
    colour: io.colour,
    session: opened.session,
    store: workspace.store,
    permission: options.yolo ? "yolo" : options.auto ? "auto" : "ask",

    buildAgent: async (request) => {
      const built = await buildAgent(workspace, {
        session: request.session,
        yolo: request.yolo,
        auto: request.auto,
        ...(request.model === undefined ? {} : { model: request.model }),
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
        close: built.close,
      };
    },

    newSession: async () => {
      current = await workspace.store.create({ meta: { source: "chat" } });
      return current;
    },

    titleRecords: (request) => titleRecords(workspace, request),
    modelProfiles: Object.keys(workspace.config.models),
    notices: workspace.notices,
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    ...(options.stdout === undefined ? {} : { stdout: options.stdout }),
  });

  // On stderr, after the frame is gone: the id is what a person types to come
  // back, and stdout may be redirected somewhere they will not look.
  writeLine(io.err, `session ${current.id}`);
  return code;
}
