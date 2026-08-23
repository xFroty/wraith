/**
 * Ink front end (milestone M7).
 *
 * This module must never start rendering as a side effect of being imported:
 * `agent run` loads the CLI only, and pulling React into that path would slow
 * down every non-interactive invocation.
 */

export function startTui(): never {
  throw new Error("The TUI is not implemented yet (see ARCHITECTURE.md, milestone M7).");
}
