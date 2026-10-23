import { statSync } from "node:fs";
import { win32 } from "node:path";
import { windowsCommandLine } from "../job";

/**
 * How an MCP server's command is started, and with which variables.
 *
 * On Windows `npx` is `npx.cmd`, which a process cannot start without
 * `cmd.exe`, so the name is looked up the way the shell would and a batch
 * file goes through `cmd.exe /d /s /c`. The escaping is cross-spawn's, which
 * is what every other MCP client starts its servers with.
 */

export interface SpawnPlan {
  file: string;
  args: string[];
  /** For `cmd.exe`: the arguments are already quoted for it. */
  verbatim: boolean;
  /** The same as one Windows command line, for the job-object helper. */
  commandLine: string;
}

export interface PlanDeps {
  platform: NodeJS.Platform;
  isFile(path: string): boolean;
}

const defaultDeps: PlanDeps = {
  platform: process.platform,
  isFile: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
};

/** The SDK's own lists, kept here so a test can ask for another system's. */
const INHERITED = {
  win32: [
    "APPDATA",
    "COMSPEC",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "PATH",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "TEMP",
    "USERNAME",
    "USERPROFILE",
    "WINDIR",
  ],
  other: ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"],
} as const;

/** Only these are inherited: the API keys in this process are not a server's business. */
export function serverEnvironment(
  hostEnv: Readonly<Record<string, string | undefined>>,
  own: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of platform === "win32" ? INHERITED.win32 : INHERITED.other) {
    const value = envValue(hostEnv, key, platform);
    // A function exported by bash: a server has no use for it, and it can carry code.
    if (value !== undefined && !value.startsWith("()")) env[key] = value;
  }
  return { ...env, ...own };
}

/** Windows names its variables case-insensitively, and a copied env keeps `Path`. */
export function envValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") return env[key];
  const found = Object.keys(env).find((name) => name.toUpperCase() === key.toUpperCase());
  return found === undefined ? undefined : env[found];
}

export function planSpawn(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  deps: PlanDeps = defaultDeps,
): SpawnPlan {
  if (deps.platform !== "win32") {
    return { file: command, args: [...args], verbatim: false, commandLine: [command, ...args].join(" ") };
  }

  const resolved = resolveOnPath(command, env, deps) ?? command;
  if (!/\.(cmd|bat)$/i.test(resolved)) {
    return { file: resolved, args: [...args], verbatim: false, commandLine: windowsCommandLine(resolved, args) };
  }

  // npm's own shims re-parse their arguments once more.
  const shim = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(resolved);
  const line = [escapeCommand(win32.normalize(resolved)), ...args.map((arg) => escapeArgument(arg, shim))].join(" ");
  const shell = envValue(env, "COMSPEC", "win32") ?? "cmd.exe";
  const shellArgs = ["/d", "/s", "/c", `"${line}"`];
  return {
    file: shell,
    args: shellArgs,
    verbatim: true,
    commandLine: [windowsCommandLine(shell, []), ...shellArgs].join(" "),
  };
}

/** Where the shell would find the command, or nothing. */
function resolveOnPath(command: string, env: Readonly<Record<string, string>>, deps: PlanDeps): string | undefined {
  const extensions = (envValue(env, "PATHEXT", "win32") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((extension) => extension !== "");
  // `node.exe` is itself; `my.server` may still be `my.server.cmd`.
  const candidates = (base: string): string[] => [
    ...(win32.extname(base) === "" ? [] : [base]),
    ...extensions.map((extension) => `${base}${extension}`),
  ];

  if (win32.isAbsolute(command) || /[\\/]/.test(command)) {
    return candidates(win32.normalize(command)).find((path) => deps.isFile(path));
  }
  const dirs = (envValue(env, "PATH", "win32") ?? "").split(";").filter((dir) => dir !== "");
  for (const dir of dirs) {
    const found = candidates(win32.join(dir, command)).find((path) => deps.isFile(path));
    if (found !== undefined) return found;
  }
  return undefined;
}

const META = /([()\][%!^"`<>&|;, *?])/g;

function escapeCommand(command: string): string {
  return command.replace(META, "^$1");
}

/** https://qntm.org/cmd, as cross-spawn applies it. */
function escapeArgument(arg: string, twice: boolean): string {
  let quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  quoted = `"${quoted}"`.replace(META, "^$1");
  return twice ? quoted.replace(META, "^$1") : quoted;
}
