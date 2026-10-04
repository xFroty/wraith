import type { ToolContext } from "@wraith-ai/core";

/**
 * A tool's context, filled in with the parts a test rarely cares about.
 *
 * Tools are plain functions — this is all the setup one needs, which is the
 * point of keeping `execute` out of the SDK's hands.
 */

export interface ToolContextOptions {
  cwd: string;
  signal?: AbortSignal;
  sessionId?: string;
  runId?: string;
  /** Receives what a write reports for the screen; ignored when absent. */
  showChange?: ToolContext["showChange"];
  /** Directories outside `cwd` the tool may use. */
  roots?: NonNullable<ToolContext["roots"]>;
}

export function toolContext(options: ToolContextOptions): ToolContext {
  return {
    cwd: options.cwd,
    signal: options.signal ?? new AbortController().signal,
    logger: {
      error: () => {},
      warn: () => {},
      info: () => {},
      debug: () => {},
    },
    sessionId: options.sessionId ?? "session-test",
    runId: options.runId ?? "run-test",
    showChange: options.showChange ?? (() => {}),
    ...(options.roots === undefined ? {} : { roots: options.roots }),
  };
}
