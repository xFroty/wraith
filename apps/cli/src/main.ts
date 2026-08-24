#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { APP_NAME, CORE_VERSION, isAgentError } from "@wraith-ai/core";
import { configPath, configShow } from "./commands/config";
import { modelsList, modelsRefresh, modelsRemote } from "./commands/models";
import {
  sessionsList,
  sessionsRemove,
  sessionsShow,
  type SessionsOptions,
} from "./commands/sessions";
import { toolsCall, toolsList, type ToolsOptions } from "./commands/tools";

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
  models refresh         Update the model capability catalog from models.dev
  tools                  List the tools the model can see, and what the policy says
  tools call <name> [json]  Run one tool directly, through the same policy
  sessions               List this project's sessions
  sessions show <id>     Print one session (add --raw for the record log)
  sessions rm <id>       Delete one session

Options:
      --cwd <dir>   Workspace root for tools (default: current directory)
      --yolo        Allow every tool call without asking
      --raw         With "sessions show": print the stored records
  -v, --version     Print the version and exit
  -h, --help        Print this help and exit
`;

export interface CliResult {
  output: string;
  code: number;
}

async function dispatch(
  positionals: string[],
  tools: ToolsOptions,
  sessions: SessionsOptions,
): Promise<CliResult> {
  const [command, subcommand, argument, extra] = positionals;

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
        case "refresh":
          return { output: await modelsRefresh(sessions.cwd), code: EXIT.ok };
        default:
          return {
            output: `Unknown subcommand: models ${subcommand}\n\n${USAGE}`,
            code: EXIT.usageError,
          };
      }
    case "tools":
      switch (subcommand) {
        case undefined:
        case "list":
          return { output: await toolsList(tools), code: EXIT.ok };
        case "call": {
          const result = await toolsCall(argument, extra, tools);
          return { output: result.output, code: result.failed ? EXIT.agentError : EXIT.ok };
        }
        default:
          return {
            output: `Unknown subcommand: tools ${subcommand}\n\n${USAGE}`,
            code: EXIT.usageError,
          };
      }
    case "sessions":
      switch (subcommand) {
        case undefined:
        case "list":
          return { output: await sessionsList(sessions), code: EXIT.ok };
        case "show":
          return { output: await sessionsShow(argument, sessions), code: EXIT.ok };
        case "rm":
          return { output: await sessionsRemove(argument, sessions), code: EXIT.ok };
        default:
          return {
            output: `Unknown subcommand: sessions ${subcommand}\n\n${USAGE}`,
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
        cwd: { type: "string" },
        yolo: { type: "boolean" },
        raw: { type: "boolean" },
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

  const cwd = parsed.values.cwd ?? process.cwd();
  const tools: ToolsOptions = { cwd, yolo: parsed.values.yolo === true };
  const sessions: SessionsOptions = { cwd, raw: parsed.values.raw === true };

  try {
    return await dispatch(parsed.positionals, tools, sessions);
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
