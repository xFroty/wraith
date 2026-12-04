# Wraith

Universal AI agent: TypeScript, Bun, AI SDK 7, any provider.

The agent lives in `@wraith-ai/core` as a library — the CLI is only its first
consumer. The same core backs a TUI, an HTTP server, a worker or an eval harness.

## Install

The `wraith` command (also `wr`) is a single executable with nothing to install
beside it: download the one for your platform from the
[releases](https://github.com/xFroty/wraith/releases) and put it on your `PATH`.

The libraries are on npm and run on Node 22+ and Bun:

```bash
npm i @wraith-ai/core      # the agent
npm i @wraith-ai/agents    # ready-made agents: createCodingAgent
```

From a checkout: `bun install`, then `bun run wraith`.

## Configure

Providers are declared in config; model ids are never hardcoded. Copy
[`examples/config.json`](./examples/config.json) to `.wraith/config.json`, then:

```bash
wraith models remote      # what does the provider offer today?
wraith models             # what have I configured?
wraith config show        # merged settings, and where each layer came from
wraith config path        # every file location it considers
```

Configuration is merged lowest to highest:

| Layer | Location |
| --- | --- |
| defaults | built in |
| user | `~/.wraith/config.json` (`%USERPROFILE%\.wraith` on Windows) |
| project | `.wraith/config.json` — commit this |
| personal | `.wraith/config.local.json` — git-ignored |
| environment | `WRAITH_*`, plus each provider's key variable |
| flags | command line |

API keys never enter a config file: each provider names an environment variable
(`apiKeyEnv`, defaulting to `<PROVIDER>_API_KEY`). See [`.env.example`](./.env.example).

## Tools and permissions

The agent ships with `read_file`, `write_file`, `edit_file`, `list_dir`, `glob`,
`grep` (ripgrep) and `bash`. Every call is checked against a policy before it
runs: rules match on tool name, path glob and command glob, and the fallback is
`permissions.mode` — `ask`, `auto` or `deny`.

```bash
wraith tools                                   # what the model sees, and what the policy says
wraith tools call grep '{"pattern":"TODO"}'    # one call, through the same policy
wraith tools call bash '{"command":"ls"}' --yolo
```

A refusal is never an exception: the model is told it was denied and takes
another route. No file tool can touch a path outside the workspace, whatever the
rules say. The shell can; every command goes through the policy like any other call.

## Using it as a library

A conversation with a model, start to finish:

```ts
import { createAgent, createConversation } from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";

const model = openrouter({ apiKey: process.env.OPENROUTER_API_KEY ?? "" }).model("anthropic/claude-opus-5");
const chat = createConversation({ agent: createAgent({ model }) });

chat.subscribe((event) => {
  if (event.type === "text-delta") process.stdout.write(event.text);
});

await chat.send("What is a prompt cache?");
await chat.send("Why does the session matter for it?"); // the same conversation, second turn
```

`createAgent` only assembles the configuration — model, tools, limits — and
runs nothing; one agent can serve any number of sessions. The conversation holds
one session and runs its turns, one at a time; `send` settles when the turn is
done. This agent has no tools, and its session lives in memory: pass `tools`
(`createToolRegistry`) and a `store` (`createFileSessionStore`) to change either.

With providers and profiles in a config object instead:

```ts
import { configSchema, registryFromConfig } from "@wraith-ai/core";

const config = configSchema.parse({
  providers: { openrouter: { type: "openrouter", apiKey: process.env.OPENROUTER_API_KEY } },
  models: { default: "openrouter:anthropic/claude-opus-5" },
  defaultModel: "default",
});
const model = await registryFromConfig(config).resolve(); // async: loads the vendor's SDK
```

Without a conversation, `run(agent, { session, prompt })` is one turn as an
event stream — for a server or an eval harness that keeps sessions itself.
[`examples/full-control.ts`](./examples/full-control.ts) shows what that host
then has to do on its own.

## Development

```bash
bun test
bun run typecheck
bun run wraith --help
```

## Layout

| Package | Purpose |
| --- | --- |
| `packages/core` | `@wraith-ai/core`: agent loop, tools, permissions, sessions, events |
| `packages/agents` | `@wraith-ai/agents`: ready-made agents composed from core |
| `packages/testing` | `@wraith-ai/testing`: scripted models and fixtures for tests |
| `packages/ui-kit` | terminal formatting shared by CLI and TUI; not published |
| `apps/cli` | the `wraith` command, compiled to a single binary |
| `apps/tui` | the Ink front end behind `wraith chat` |

## Configuration reference

See [`examples/config.json`](./examples/config.json) for a worked example covering
several providers, model profiles with reasoning effort, and permission rules.

## Building on it

[`USING-WRAITH.md`](./USING-WRAITH.md) is a self-contained guide for writing code
against the core — a minimal working agent, a tool of your own, and the rules the
types do not tell you. [`examples/custom-tool.ts`](./examples/custom-tool.ts) is
the same thing as a file that compiles.

## Licence

[MIT](./LICENSE)
