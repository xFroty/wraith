#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { CORE_VERSION } from "@agent/core";

/** Exit codes are part of the CLI contract (ARCHITECTURE.md §8.2). */
export const EXIT = {
  ok: 0,
  agentError: 1,
  usageError: 2,
  interrupted: 130,
} as const;

const USAGE = `agent — universal AI agent

Usage:
  agent <command> [options]

Commands:
  (none yet — see ARCHITECTURE.md, milestone M5)

Options:
  -v, --version   Print the version and exit
  -h, --help      Print this help and exit
`;

export function runCli(argv: string[]): { output: string; code: number } {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { output: `${message}\n\n${USAGE}`, code: EXIT.usageError };
  }

  if (parsed.values.version) return { output: CORE_VERSION, code: EXIT.ok };
  if (parsed.values.help) return { output: USAGE, code: EXIT.ok };
  if (parsed.positionals.length === 0) return { output: USAGE, code: EXIT.ok };

  return {
    output: `Unknown command: ${parsed.positionals[0]}\n\n${USAGE}`,
    code: EXIT.usageError,
  };
}

if (import.meta.main) {
  const { output, code } = runCli(process.argv.slice(2));
  const stream = code === EXIT.ok ? process.stdout : process.stderr;
  stream.write(`${output}\n`);
  process.exit(code);
}
