import type { ToolContext } from "@wraith-ai/core";

/**
 * A tool's context, filled in with the parts a test rarely cares about.
 *
 * Tools are plain functions, so this context is all the setup a test needs.
 */

export interface ToolContextOptions {
  cwd: string;
  signal?: AbortSignal;
  sessionId?: string;
  runId?: string;
  /** Receives what a write reports for the screen; ignored when absent. */
  showChange?: ToolContext["showChange"];
  /** Receives the images a tool returns to the model; ignored when absent. */
  attach?: ToolContext["attach"];
  /** Directories outside `cwd` the tool may use. */
  roots?: NonNullable<ToolContext["roots"]>;
  /** Where an oversized result is saved; without it the tool cuts in place. */
  resultsDir?: string;
  /** The task this call may become; absent for a call that cannot be deferred. */
  task?: NonNullable<ToolContext["task"]>;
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
    attach: options.attach ?? (() => {}),
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    ...(options.resultsDir === undefined ? {} : { resultsDir: options.resultsDir }),
    ...(options.task === undefined ? {} : { task: options.task }),
  };
}
