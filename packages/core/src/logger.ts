/**
 * The core never writes to a terminal, so logging is a port. Hosts pass an
 * implementation in; tests pass a recorder; the default swallows everything.
 */

export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

export type LogFields = Record<string, unknown>;

export interface Logger {
  error(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  debug(message: string, fields?: LogFields): void;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

export const noopLogger: Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
};

/** Wraps a logger so calls below `level` are dropped before reaching it. */
export function withLevel(logger: Logger, level: LogLevel): Logger {
  const threshold = LEVEL_RANK[level];
  const gate =
    (method: keyof Logger, rank: number) =>
    (message: string, fields?: LogFields): void => {
      if (rank <= threshold) logger[method](message, fields);
    };

  return {
    error: gate("error", LEVEL_RANK.error),
    warn: gate("warn", LEVEL_RANK.warn),
    info: gate("info", LEVEL_RANK.info),
    debug: gate("debug", LEVEL_RANK.debug),
  };
}
