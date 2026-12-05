# Wraith

A TypeScript library for building coding agents. Any model, with permissions and
sessions built in.

You embed the agent in your own app: a script, a server, a bot, a test. It reads
and edits files, searches, runs commands and asks you before it does anything the
rules do not allow. It runs on Node 22+ and Bun. Wraith is a side project, at
0.x, MIT-licensed.

```bash
npm i @wraith-ai/agents @wraith-ai/core
```

## A coding agent in one file

```ts
import { createInterface } from "node:readline/promises";
import { createCodingAgent } from "@wraith-ai/agents";
import type { ApprovalHandler } from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("Set OPENROUTER_API_KEY");

// The key lives in the model; so does the reasoning effort.
const model = openrouter({ apiKey }).model("anthropic/claude-haiku-5.5", {
  settings: { reasoning: "low" },
});

// Asked before a write, a shell command or anything else the policy leaves open.
const ask: ApprovalHandler = async (request) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`\nAllow ${request.summary}? [y/N] `);
    return answer.trim().toLowerCase() === "y" ? "approved" : "denied";
  } finally {
    rl.close();
  }
};

const agent = await createCodingAgent({
  cwd: process.cwd(),          // the workspace the tools act in
  model,
  approve: ask,
  sessions: ".agent-sessions", // a journal per conversation, resumable; relative to the process's directory
});

const stop = agent.conversation.subscribe((event) => {
  if (event.type === "text-delta") process.stdout.write(event.text);
  if (event.type === "tool-call") process.stdout.write(`\n[${event.toolName}]\n`);
  if (event.type === "turn-error") process.stderr.write(`\n${event.error.message}\n`);
});

try {
  await agent.conversation.send(process.argv.slice(2).join(" ") || "describe this project in three sentences");
  process.stdout.write(`\n\nsession ${agent.conversation.session.id}\n`);
} finally {
  stop();
  await agent.close();
}
```

```bash
export OPENROUTER_API_KEY=sk-or-...
node agent.ts "what does this project do?"   # Node 22.18+ runs TypeScript as is; or: bun agent.ts
```

The project's `package.json` needs `"type": "module"`.

The `grep` tool needs [ripgrep](https://github.com/BurntSushi/ripgrep) on `PATH`.
On Windows, the `bash` tool uses Git Bash, found through `git`.

## What you get

- **Tools:** `read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`,
  `bash`, `web_fetch` and `web_search`. Long commands can run in the background,
  and the agent can start sub-agents. Tools from MCP servers join them, and your
  own tools are a function and a schema.
- **Permissions:** every call is checked before it runs. Rules match on tool,
  path, command and domain, and each answers `allow`, `ask` or `deny`. `ask`
  goes to your approval handler. A denial goes back to the model as the tool's
  result, so it takes another route instead of the run ending.
- **An optional classifier** answers approval questions with a model. It only
  narrows what reaches a human: it can never allow what the policy denies, and
  when it is unsure it asks you.
- **Sessions** are an append-only journal you can resume, on disk or in your
  own store. Every approval records who decided it: you, the classifier, or
  nobody.
- **Any model:** OpenRouter, or any OpenAI-compatible endpoint, including local
  ones (Ollama, vLLM). Reasoning effort, prices, context windows and the cost of
  each call are tracked.
- **Long conversations** are compacted when the context fills, for any model whose
  window is known (from the models.dev catalog, or set by you). The system prompt
  never changes, so the provider's prompt cache keeps working; `AGENTS.md` is
  sent as a message, and a project's only once you trust the project.
- **No terminal in the core:** it emits typed events. The same agent runs in a
  CLI, behind an HTTP server or in a test with a scripted model
  (`@wraith-ai/testing`).

## Going lower

`createCodingAgent` composes the pieces of `@wraith-ai/core`. For full control,
build a conversation yourself:

```ts
import { createAgent, createConversation } from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";

const model = openrouter({ apiKey: process.env.OPENROUTER_API_KEY ?? "" }).model("anthropic/claude-haiku-5.5");
const chat = createConversation({ agent: createAgent({ model }) });

chat.subscribe((event) => {
  if (event.type === "text-delta") process.stdout.write(event.text);
});

await chat.send("What is a prompt cache?");
await chat.send("Why does the session matter for it?"); // the same conversation, second turn
```

This agent has no tools and keeps its session in memory: pass `tools`
(`createToolRegistry`) and a `store` (`createFileSessionStore`) to change either.
Without a conversation, `run(agent, { session, prompt })` is one turn as an event
stream, for a server or an eval harness that keeps sessions itself.

- [`examples/`](./examples): compiled examples, covering a custom tool, custom
  approval, an HTTP server, MCP, sub-agents, background tasks, resuming a session,
  images, and cost and context.
- [`wraith-skills/using-wraith`](./wraith-skills/using-wraith/SKILL.md): a skill
  for coding agents that write code on Wraith, with the rules the types do not
  show. Copy the folder into your agent's skills directory, for example
  `.claude/skills/using-wraith/` in your project.

| Package | What it is |
| --- | --- |
| [`@wraith-ai/core`](./packages/core) | the agent loop, tools, permissions, sessions, providers, events |
| [`@wraith-ai/agents`](./packages/agents) | ready-made agents: `createCodingAgent` |
| [`@wraith-ai/testing`](./packages/testing) | scripted models and fixtures for testing agents |

## Also: a CLI and a TUI

`wraith` is a command built on the same library, shipped as a single
executable for Windows, Linux and macOS on the
[releases](https://github.com/xFroty/wraith/releases) page. `wraith run "..."`
runs one task; `wraith chat` opens a terminal UI.

The TUI is early and rough. It exists mostly to dogfood the library, so judge
the library by the code above, not by the TUI.

```bash
wraith doctor             # what is installed, configured and missing
wraith models remote      # what the provider offers today
wraith tools              # what the model sees, and what the policy says of each tool
wraith config show        # merged settings, and where each layer came from
```

The CLI reads `~/.wraith/config.json` (`%USERPROFILE%\.wraith` on Windows), then a
project's `.wraith/config.json` once you trust the project, then `WRAITH_*`
variables and flags. API keys come from each provider's variable
(`<PROVIDER>_API_KEY`) or from `wraith key set`. [`examples/config.json`](./examples/config.json)
covers several providers, model profiles with reasoning effort and permission rules.

## Development

```bash
bun install
bun test
bun run typecheck
bun run wraith --help     # the CLI from source
```

`packages/ui-kit` (terminal formatting), `apps/cli` and `apps/tui` are not
published. [`AGENTS.md`](./AGENTS.md) and [`docs/internals/`](./docs/internals) explain
how the code is laid out and why.

## Licence

[MIT](./LICENSE)
