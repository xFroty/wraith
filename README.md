# AI Agent

Universal AI agent template: TypeScript, Bun, AI SDK 7, OpenRouter.

The agent logic lives in `@agent/core` as a library — the CLI is only its first
consumer. The same core backs a TUI, an HTTP server, a worker or an eval harness.

## Requirements

- [Bun](https://bun.com) — version pinned in `.bun-version`
- An [OpenRouter](https://openrouter.ai/keys) API key in `.env` (see `.env.example`)

## Getting started

```bash
bun install
bun test
bun run typecheck
bun run agent --help
```

## Layout

| Package | Purpose |
| --- | --- |
| `packages/core` | agent loop, tools, permissions, sessions, events |
| `packages/ui-kit` | terminal formatting shared by CLI and TUI |
| `packages/testing` | fixtures shared across test suites |
| `apps/cli` | command line entrypoint, compiled to a single binary |
| `apps/tui` | Ink front end (milestone M7) |

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — design, contracts and the milestone plan
- [CLAUDE.md](./CLAUDE.md) — working agreements for this repository
