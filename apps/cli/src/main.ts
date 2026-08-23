#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { APP_NAME, CORE_VERSION, isAgentError } from "@wraith-ai/core";
import { configPath, configShow } from "./commands/config";
import { modelsList, modelsRemote } from "./commands/models";

/** Exit codes are part of the CLI contract (ARCHITECTURE.md §8.2). */
export const EXIT = {
  ok: 0,
  agentError: 1,
  usageError: 2,
  interrupted: 130,
} as const;

const USAGE = `${APP_NAME} — universal AI agent

Usage:
  ${APP_NAME} <command> [options]     (alias: wr)

Commands:
  config show            Print the merged configuration and where it came from
  config path            Print the config and data file locations
  models                 List configured providers and model profiles
  models remote [name]   Ask a provider which models it currently offers

Options:
  -v, --version   Print the version and exit
  -h, --help      Print this help and exit
`;

export interface CliResult {
  output: string;
  code: number;
}

async function dispatch(positionals: string[]): Promise<CliResult> {
  const [command, subcommand, argument] = positionals;

  switch (command) {
    case "config":
      switch (subcommand) {
        case "show":
        case undefined:
          return { output: configShow(), code: EXIT.ok };
        case "path":
          return { output: configPath(), code: EXIT.ok };
        default:
          return {
            output: `Unknown subcommand: config ${subcommand}\n\n${USAGE}`,
            code: EXIT.usageError,
          };
      }
    case "models":
      switch (subcommand) {
        case undefined:
          return { output: modelsList(), code: EXIT.ok };
        case "remote":
          return { output: await modelsRemote(argument), code: EXIT.ok };
        default:
          return {
            output: `Unknown subcommand: models ${subcommand}\n\n${USAGE}`,
            code: EXIT.usageError,
          };
      }
    default:
      return { output: `Unknown command: ${command}\n\n${USAGE}`, code: EXIT.usageError };
  }
}

export async function runCli(argv: string[]): Promise<CliResult> {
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

  try {
    return await dispatch(parsed.positionals);
  } catch (error) {
    if (isAgentError(error)) {
      return { output: `${error.code}: ${error.message}`, code: EXIT.agentError };
    }
    throw error;
  }
}

if (import.meta.main) {
  const { output, code } = await runCli(process.argv.slice(2));
  const stream = code === EXIT.ok ? process.stdout : process.stderr;
  stream.write(`${output}\n`);
  process.exit(code);
}
