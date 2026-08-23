/**
 * Events carry a timestamp and a run id. A test that cannot pin those cannot
 * assert on an event stream, so the agent takes both as injected functions and
 * these are what tests inject.
 */

/** A clock that advances by a fixed step on every read. */
export function fixedClock(start = 1_000, stepMs = 1): () => number {
  let current = start - stepMs;
  return () => {
    current += stepMs;
    return current;
  };
}

/** Ids that are stable across runs: run-1, run-2, … */
export function sequentialIds(): (prefix: string) => string {
  const counters = new Map<string, number>();
  return (prefix) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}-${next}`;
  };
}
