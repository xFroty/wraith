# Wraith

Universal AI agent: TypeScript, Bun, AI SDK 7, any provider.

The agent lives in `@wraith-ai/core` as a library — the CLI is only its first
consumer. The same core backs a TUI, an HTTP server, a worker or an eval harness.

## Install

```bash
bun install          # from a checkout
```

Once published, `npm i -g @wraith-ai/cli` provides the `wraith` command
(aliased to `wr`).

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
| user | `~/.config/wraith/config.json` · `%APPDATA%\wraith\config.json` |
| project | `.wraith/config.json` — commit this |
| personal | `.wraith/config.local.json` — git-ignored |
| environment | `WRAITH_*`, plus each provider's key variable |
| flags | command line |

API keys never enter a config file: each provider names an environment variable
(`apiKeyEnv`, defaulting to `<PROVIDER>_API_KEY`). See [`.env.example`](./.env.example).

## Using it as a library

A host that already has its settings skips file discovery entirely:

```ts
import { configSchema, createProviderRegistry } from "@wraith-ai/core";

const config = configSchema.parse({
  providers: { openrouter: { type: "openrouter", apiKey: process.env.OPENROUTER_KEY } },
  models: { default: "openrouter:anthropic/claude-opus-5" },
  defaultModel: "default",
});
```

## Development

```bash
bun test
bun run typecheck
bun run wraith --help
```

## Layout

| Package | Purpose |
| --- | --- |
| `packages/core` | agent loop, tools, permissions, sessions, events |
| `packages/ui-kit` | terminal formatting shared by CLI and TUI |
| `packages/testing` | fixtures shared across test suites |
| `apps/cli` | command line entrypoint, compiled to a single binary |
| `apps/tui` | Ink front end (milestone M7) |

## Configuration reference

See [`examples/config.json`](./examples/config.json) for a worked example covering
several providers, model profiles with reasoning effort, and permission rules.
