#!/usr/bin/env bun
import { parseArgs } from "node:util";
import {
  APP_NAME,
  CORE_VERSION,
  isAgentError,
  stopRunningProcesses,
  type AgentErrorCode,
} from "@wraith-ai/core";
import { chatCommand } from "./commands/chat";
import { configInit, configPath, configSet, configShow } from "./commands/config";
import { doctor } from "./commands/doctor";
import { keyList, keyRemove, keySet } from "./commands/key";
import { login, logout } from "./commands/login";
import { mcpAdd, mcpGet, mcpList, mcpLogin, mcpLogout, mcpRemove } from "./commands/mcp";
import { modelsList, modelsRefresh, modelsRemote } from "./commands/models";
import { rpcCommand } from "./commands/rpc";
import { runCommand, type RunOptions } from "./commands/run";
import {
  sessionsList,
  sessionsRemove,
  sessionsShow,
  type SessionsOptions,
} from "./commands/sessions";
import { toolsCall, toolsList, type ToolsOptions } from "./commands/tools";
import { hintFor } from "./hints";
import { type CliIO, processIO, writeLine } from "./io";
import { decideTrust, type Scope, trustCommand } from "./trust";

const COMMANDS = new Set([
  "run",
  "chat",
  "rpc",
  "config",
  "doctor",
  "key",
  "login",
  "logout",
  "mcp",
  "models",
  "tools",
  "sessions",
  "trust",
]);

/** Exit codes are part of the CLI contract. */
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
  run "<prompt>"         Run the agent once and stream the result
  chat                   Open the interactive front end
  rpc                    Hold one conversation for another program: JSON lines in, JSON lines out
  config show            Print the merged configuration and where it came from
  config path            Print the config and data file locations
  config init            Write a config file with every setting and its default
  config set <path> <v>  Set one setting; writes your personal layer, not the team's
  doctor                 Report what this environment can actually do; exits 2 if not
  key set <provider>     Store an API key — a provider's, or "exa" for web search
  key list               Show where each key comes from, not the key
  key rm <provider>      Forget a stored key
  login <provider>       Sign in with a subscription; "login codex" adds the provider if missing
  logout <provider>      Forget that sign-in
  mcp add <name> -- <command> [args]   Add an MCP server that runs as a process
  mcp add <name> --url <url>           Add one that runs somewhere else
  mcp list               Connect to every MCP server and say how it went
  mcp get <name>         Show one server's entry and where it is written
  mcp remove <name>      Remove a server from the file that has it
  mcp login <name>       Sign in to a server at a URL that asks for it
  mcp logout <name>      Forget that sign-in
  models                 List configured providers and model profiles
  models remote [name]   Ask a provider which models it currently offers
  models refresh         Update the model capability catalog from models.dev
  tools                  List the tools the model can see, and what the policy says
  tools call <name> [json]  Run one tool directly, through the same policy
  tools call <name> [json] --explain   Ask the classifier about it, run nothing
  sessions               List this project's sessions
  sessions show <id>     Print one session (add --raw for the record log)
  sessions rm <id>       Delete one session
  trust                  Load this project's own settings from now on
  trust --revoke         Ignore this project's own settings from now on

Options:
      --cwd <dir>       Workspace root for tools (default: current directory)
      --yolo            Allow every tool call without asking
      --auto            Let a model vet tool calls instead of asking about each
      --explain         With "tools call": show the classifier's verdict, run nothing
      --classic         With "chat": draw in the terminal's own scrollback
      --fullscreen      With "chat": take the screen, even after a failed start
      --json            With "run": one AgentEvent per line (NDJSON)
      --model <ref>     Profile name or "provider:model" for this run, chat or rpc
      --max-steps <n>   With "run" and "rpc": stop each turn after this many steps
  -i, --image <path>    With "run": attach a PNG, JPEG, GIF or WebP image; repeatable
  -c, --continue        Continue this project's most recent run, chat or rpc
      --session <id>    Continue a specific session; it has to exist
      --reasoning       With "run": show the model's reasoning, when it emits any
      --verbose         With "run": show steps and token counts
      --source <kind>   With "sessions": show only "run", "chat" or "rpc" sessions
      --raw             With "sessions show": print the stored records
      --user            With "config set": write ~/.wraith/config.json
      --unset           With "config set": remove the setting instead
      --trust           Load this project's settings for this run, without remembering it
      --url <url>       With "mcp add": the server's address
  -e, --env KEY=VALUE   With "mcp add": a variable for the server; repeatable
  -H, --header "N: v"   With "mcp add": a header for the server; repeatable
  -s, --scope <scope>   With "mcp add" and "mcp remove": user (default), project or local
      --no-browser      With "mcp login": print the address, open nothing
  -v, --version         Print the version and exit
  -h, --help            Print this help and exit

The prompt for "run" may also be piped in:  echo "..." | ${APP_NAME} run
`;

interface Parsed {
  positionals: string[];
  values: Record<string, unknown>;
}

/**
 * Commands that answer with a finished string keep doing so — only `run` needs
 * to stream. The dispatcher writes what it is given; `run` writes as it goes.
 */
async function dispatch(io: CliIO, parsed: Parsed): Promise<number> {
  const [command, subcommand, argument, extra] = parsed.positionals;
  const cwd = (parsed.values.cwd as string | undefined) ?? process.cwd();
  const flag = (name: string): boolean => parsed.values[name] === true;
  const text = (name: string): string | undefined => parsed.values[name] as string | undefined;

  const answer = (output: string, code: number = EXIT.ok): number => {
    writeLine(code === EXIT.ok ? io.out : io.err, output);
    return code;
  };

  const unknown = (what: string): number => answer(`Unknown ${what}\n\n${USAGE}`, EXIT.usageError);
  if (command === undefined || !COMMANDS.has(command)) return unknown(`command: ${command}`);

  // The answer itself, so it must not be asked first.
  if (command === "trust") return answer(trustCommand(cwd, flag("revoke")));

  // Decided before anything reads the project's files, let alone the network.
  // `rpc`'s stdin carries commands, so a trust question there would eat the first one.
  const asker = command === "rpc" ? { ...io, interactive: false } : io;
  const scope: Scope = { cwd, project: await decideTrust(asker, { cwd, once: flag("trust") }) };

  const tools: ToolsOptions = {
    ...scope,
    yolo: flag("yolo"),
    explain: flag("explain"),
    ...(text("session") === undefined ? {} : { sessionId: text("session") as string }),
  };
  const sessions: SessionsOptions = {
    ...scope,
    raw: flag("raw"),
    ...(text("source") === undefined ? {} : { source: text("source") as string }),
  };

  switch (command) {
    case "run": {
      const maxSteps = text("max-steps");
      if (maxSteps !== undefined && !/^[1-9][0-9]*$/.test(maxSteps)) {
        return answer(`--max-steps expects a positive number, got "${maxSteps}"`, EXIT.usageError);
      }
      const options: RunOptions = {
        ...scope,
        json: flag("json"),
        yolo: flag("yolo"),
        auto: flag("auto"),
        reasoning: flag("reasoning"),
        verbose: flag("verbose"),
        continueSession: flag("continue"),
        ...(subcommand === undefined ? {} : { prompt: subcommand }),
        ...(text("model") === undefined ? {} : { model: text("model") as string }),
        ...(text("session") === undefined ? {} : { sessionId: text("session") as string }),
        ...(maxSteps === undefined ? {} : { maxSteps: Number(maxSteps) }),
        images: (parsed.values.image as string[] | undefined) ?? [],
      };
      return runCommand(io, options);
    }

    case "rpc": {
      const ignored = [
        ...(subcommand === undefined ? [] : ["a prompt argument"]),
        ...(parsed.values.image === undefined ? [] : ["--image"]),
        ...["reasoning", "verbose", "json", "classic", "fullscreen"].filter(flag).map((name) => `--${name}`),
      ];
      if (ignored.length > 0) {
        return answer(
          `"${APP_NAME} rpc" takes no ${ignored.join(", ")}: prompts and images come as commands on stdin.`,
          EXIT.usageError,
        );
      }
      const maxSteps = text("max-steps");
      if (maxSteps !== undefined && !/^[1-9][0-9]*$/.test(maxSteps)) {
        return answer(`--max-steps expects a positive number, got "${maxSteps}"`, EXIT.usageError);
      }
      return rpcCommand(io, {
        ...scope,
        yolo: flag("yolo"),
        auto: flag("auto"),
        continueSession: flag("continue"),
        ...(text("model") === undefined ? {} : { model: text("model") as string }),
        ...(text("session") === undefined ? {} : { sessionId: text("session") as string }),
        ...(maxSteps === undefined ? {} : { maxSteps: Number(maxSteps) }),
      });
    }

    case "chat": {
      // Options are parsed for every command, so these would be taken and do nothing.
      const runOnly = [
        ...(text("max-steps") === undefined ? [] : ["--max-steps"]),
        ...(parsed.values.image === undefined ? [] : ["--image"]),
        ...["reasoning", "verbose", "json"].filter(flag).map((name) => `--${name}`),
      ];
      if (runOnly.length > 0) {
        return answer(
          `${runOnly.join(", ")} only apply to "${APP_NAME} run"; chat does not take them.`,
          EXIT.usageError,
        );
      }
      // Refused here, not in the command: a wrong invocation is a usage error,
      // and the dispatcher owns those.
      if (!io.interactive) {
        return answer(
          'No terminal on stdin, so there is nobody to chat with. Use "wraith run" for a pipe.',
          EXIT.usageError,
        );
      }
      if (flag("classic") && flag("fullscreen")) {
        return answer('Pick one: "--classic" or "--fullscreen".', EXIT.usageError);
      }
      return chatCommand(io, {
        ...scope,
        classic: flag("classic"),
        fullscreen: flag("fullscreen"),
        yolo: flag("yolo"),
        auto: flag("auto"),
        continueSession: flag("continue"),
        ...(text("model") === undefined ? {} : { model: text("model") as string }),
        ...(text("session") === undefined ? {} : { sessionId: text("session") as string }),
      });
    }

    case "config":
      switch (subcommand) {
        case "show":
        case undefined:
          return answer(configShow(scope));
        case "path":
          return answer(configPath(scope));
        case "init":
          return answer(await configInit(scope, flag("force")));
        case "set":
          return answer(
            await configSet(argument, extra, { ...scope, user: flag("user"), unset: flag("unset") }),
          );
        default:
          return unknown(`subcommand: config ${subcommand}`);
      }

    case "doctor": {
      const report = await doctor(scope);
      // The report goes to stdout either way — a bad verdict is the reason
      // somebody ran this, so it is the answer, not an error message. Exit 2
      // rather than 1: the environment is the caller's to fix and a retry
      // changes nothing.
      writeLine(io.out, report.output);
      return report.ok ? EXIT.ok : EXIT.usageError;
    }

    case "key":
      switch (subcommand) {
        case undefined:
        case "list":
          return answer(keyList(scope));
        case "set":
          return answer(await keySet(argument, io, scope));
        case "rm":
          return answer(await keyRemove(argument, scope));
        default:
          return unknown(`subcommand: key ${subcommand}`);
      }

    case "login":
      return answer(await login(subcommand, io, scope));

    case "logout":
      return answer(await logout(subcommand, scope));

    case "mcp": {
      const list = (name: string): string[] => (parsed.values[name] as string[] | undefined) ?? [];
      switch (subcommand) {
        case undefined:
        case "list":
          return answer(await mcpList(scope));
        case "add":
          return answer(
            await mcpAdd({
              ...scope,
              name: argument,
              command: parsed.positionals.slice(3),
              env: list("env"),
              headers: list("header"),
              ...(text("url") === undefined ? {} : { url: text("url") as string }),
              ...(text("scope") === undefined ? {} : { scope: text("scope") as string }),
            }),
          );
        case "get":
          return answer(await mcpGet(argument, scope));
        case "login":
          return answer(await mcpLogin(argument, io, scope, { noBrowser: flag("no-browser") }));
        case "logout":
          return answer(await mcpLogout(argument, scope));
        case "remove":
        case "rm":
          return answer(
            await mcpRemove(argument, { ...scope, ...(text("scope") === undefined ? {} : { scope: text("scope") as string }) }),
          );
        default:
          return unknown(`subcommand: mcp ${subcommand}`);
      }
    }

    case "models":
      switch (subcommand) {
        case undefined:
          return answer(modelsList(scope));
        case "remote":
          return answer(await modelsRemote(scope, argument));
        case "refresh":
          return answer(await modelsRefresh(scope));
        default:
          return unknown(`subcommand: models ${subcommand}`);
      }

    case "tools":
      switch (subcommand) {
        case undefined:
        case "list":
          return answer(await toolsList(tools));
        case "call": {
          const result = await toolsCall(argument, extra, tools);
          return answer(result.output, result.failed ? EXIT.agentError : EXIT.ok);
        }
        default:
          return unknown(`subcommand: tools ${subcommand}`);
      }

    case "sessions":
      switch (subcommand) {
        case undefined:
        case "list":
          return answer(await sessionsList(sessions));
        case "show":
          return answer(await sessionsShow(argument, sessions));
        case "rm":
          return answer(await sessionsRemove(argument, sessions));
        default:
          return unknown(`subcommand: sessions ${subcommand}`);
      }

    default:
      return unknown(`command: ${command}`);
  }
}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
        cwd: { type: "string" },
        yolo: { type: "boolean" },
        auto: { type: "boolean" },
        explain: { type: "boolean" },
        classic: { type: "boolean" },
        fullscreen: { type: "boolean" },
        json: { type: "boolean" },
        model: { type: "string" },
        "max-steps": { type: "string" },
        image: { type: "string", short: "i", multiple: true },
        continue: { type: "boolean", short: "c" },
        session: { type: "string" },
        reasoning: { type: "boolean" },
        verbose: { type: "boolean" },
        source: { type: "string" },
        raw: { type: "boolean" },
        force: { type: "boolean" },
        user: { type: "boolean" },
        unset: { type: "boolean" },
        trust: { type: "boolean" },
        revoke: { type: "boolean" },
        url: { type: "string" },
        env: { type: "string", short: "e", multiple: true },
        header: { type: "string", short: "H", multiple: true },
        scope: { type: "string", short: "s" },
        "no-browser": { type: "boolean" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeLine(io.err, `${message}\n\n${USAGE}`);
    return EXIT.usageError;
  }

  if (parsed.values.version === true) {
    writeLine(io.out, CORE_VERSION);
    return EXIT.ok;
  }
  if (parsed.values.help === true || parsed.positionals.length === 0) {
    writeLine(io.out, USAGE);
    return EXIT.ok;
  }

  try {
    return await dispatch(io, { positionals: parsed.positionals, values: parsed.values });
  } catch (error) {
    if (isAgentError(error)) {
      const advice = hintFor(error);
      writeLine(io.err, `${error.code}: ${error.message}${advice === undefined ? "" : ` ${advice}`}`);
      return exitCodeFor(error.code);
    }
    throw error;
  }
}

/**
 * Which failures are the caller's to fix.
 *
 * A `2` means the invocation or the configuration is wrong and retrying changes
 * nothing; a `1` means the run itself failed and might not next time. Codes not
 * listed here are the second kind, which is the safer default for anything new.
 */
const USAGE_ERRORS = new Set<AgentErrorCode>([
  "attachment/invalid",
  "attachment/too-large",
  "attachment/unsupported-type",
  "config/invalid",
  "config/unreadable",
  "config/missing-api-key",
  "config/not-signed-in",
  "model/not-configured",
  "model/unknown-alias",
  "provider/unknown",
  "session/not-found",
  "tool/not-found",
]);

function exitCodeFor(code: AgentErrorCode): number {
  if (code === "run/aborted") return EXIT.interrupted;
  return USAGE_ERRORS.has(code) ? EXIT.usageError : EXIT.agentError;
}

// No top-level `await`: `bun build --compile --bytecode` refuses such a module,
// and an `await` would silently cost the binary its faster start.
if (import.meta.main) {
  void runCli(process.argv.slice(2), processIO()).then((code) => {
    // `/exit` mid-turn leaves without cancelling, and on Windows a child
    // outlives its parent.
    stopRunningProcesses();
    process.exit(code);
  });
}
