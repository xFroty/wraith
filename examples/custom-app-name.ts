/**
 * Building your own agent on this core, under your own name.
 *
 * The point is one line: `defineApp({ name: "forge" })`. Pass the result to
 * `loadConfig` and every path follows it — `.forge/config.json` beside the code,
 * `~/.forge/` for the user's own files, `FORGE_HOME` to relocate that,
 * `FORGE_MODEL` and the rest of the environment variables.
 *
 * You need this only if your product reads configuration from disk, which means
 * you are building a CLI or a TUI. **Importing the core as a library needs none
 * of it:** a library host never calls `loadConfig`, builds its `Config` object
 * itself, and no directory of ours is ever created (§5.10).
 *
 * Run it with:  bun run examples/custom-app-name.ts "list the files here"
 */

import {
  agentForModel,
  builtinToolSource,
  createPermissionPolicy,
  createProviderRegistry,
  createSession,
  createToolRegistry,
  defineApp,
  loadConfig,
  run,
  type AgentEvent,
} from "@wraith-ai/core";

/**
 * One argument, because everything derives from the name:
 *
 *   name: "forge"  →  projectDirName: ".forge",  envPrefix: "FORGE"
 *
 * Override either derived value on its own when you need to —
 * `defineApp({ name: "forge", envPrefix: "FRG" })` — but reach for that only if
 * something forces it. A prefix that does not match the command is one more
 * thing your users have to remember.
 *
 * The file names *inside* the directory stay ours: `config.json`, `prompt.md`,
 * `credentials.json`. The directory already tells them apart from anyone
 * else's, so there is nothing to configure.
 */
const FORGE = defineApp({ name: "forge" });

export async function main(prompt: string): Promise<void> {
  const cwd = process.cwd();

  // The identity goes in here, and that is the whole integration. `paths` comes
  // back pointing at .forge and ~/.forge, so sessions, the capability cache and
  // stored API keys all land under your name rather than ours.
  const { config, paths } = loadConfig({ app: FORGE, cwd, project: "trusted" });

  const providers = createProviderRegistry(config, {
    env: (variable) => process.env[variable],
    // Only branding, but the kind that wastes somebody's afternoon: without it
    // "set defaultModel in .wraith/config.json" sends your user to a file that
    // does not exist in your product.
    app: FORGE,
  });
  const model = await providers.resolve(config.defaultModel);

  const tools = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd,
    policy: createPermissionPolicy(config.permissions, { cwd }),
  });

  const agent = agentForModel(model, { tools, maxSteps: config.limits.maxSteps });
  const session = createSession(`session-${String(Date.now())}`);

  // Absent when started from the home directory: its `.forge` is the user's own.
  process.stderr.write(`${FORGE.name}: reading ${paths.projectConfig ?? paths.userConfig}\n`);

  const stream = run(agent, { session, prompt });
  let next = await stream.next();
  while (!next.done) {
    render(next.value);
    next = await stream.next();
  }

  await tools.close();
}

function render(event: AgentEvent): void {
  switch (event.type) {
    case "text-delta":
      process.stdout.write(event.text);
      break;
    case "tool-error":
      process.stdout.write(`\n✗ ${event.toolName}: ${event.error.message}\n`);
      break;
    default:
      break;
  }
}

/**
 * The one thing worth checking before you ship a rebranded build.
 *
 * `loadConfig` walks up from the working directory looking for your project
 * directory, and it deliberately refuses to treat the user's home directory as
 * a project. Without that refusal, every repository under `C:\Users\someone` —
 * which on Windows is most of them — silently shares one config and one session
 * directory as soon as `~/.forge` exists, which it does the moment your user
 * stores an API key. Nothing errors. Everything runs against the wrong project.
 *
 * The guard compares against *your* directory name, which is the reason the
 * identity has to reach it: a product called `.forge` guarding against
 * `.wraith` guards against nothing, and fails exactly this way.
 *
 * This reproduces the situation — a repository under the home directory, and
 * `~/.forge` the only project directory in sight — and asserts you get the
 * repository rather than the home directory.
 */
export function homeIsNotTheProjectRoot(home: string, repository: string): boolean {
  const { paths } = loadConfig({
    app: FORGE,
    // Only the paths are wanted, so none of the project's settings need loading.
    project: "untrusted",
    cwd: repository,
    // The real one stats the disk. Injected here so the example proves the rule
    // instead of proving what happens to be on the machine running it.
    hasProjectDir: (directory) => directory === home,
  });
  return paths.projectRoot === repository;
}

if (import.meta.main) {
  await main(process.argv[2] ?? "list the files in this directory");
}
