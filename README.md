# Wraith

A whole coding agent in one function call. TypeScript, MIT.

```ts
const agent = await createCodingAgent({
  cwd,
  model,
  approve: askMe,          // your function: a terminal prompt, a Slack button
  sessions: ".sessions",   // where conversations are kept, to resume them
});

await agent.conversation.send("fix the failing test");
```

That agent reads and edits files, searches and runs commands. It hands work to
sub-agents, keeps going while your test suite runs in the background, asks you
before anything your rules don't allow, and picks up where it left off after a
restart. None of it is a plugin you install or something you wire up.

When you need something different, you replace one piece and keep the rest:
your own tools, your own rules, sessions in your own database, or your own agent
built from the same parts.

```bash
npm i @wraith-ai/agents @wraith-ai/core
```

It runs on Node 22+ and Bun. Wraith is a side project, at 0.x.

## The whole file

```ts
import { createInterface } from "node:readline/promises";
import { createCodingAgent } from "@wraith-ai/agents";
import type { ApprovalHandler } from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("Set OPENROUTER_API_KEY");

const model = openrouter({ apiKey }).model("anthropic/claude-haiku-5.5", {
  settings: { reasoning: "low" },
});

// Asked before a write, a shell command or anything else the rules leave open.
const askMe: ApprovalHandler = async (request) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`\nAllow ${request.summary}? [y/N] `);
    return answer.trim().toLowerCase() === "y" ? "approved" : "denied";
  } finally {
    rl.close();
  }
};

const agent = await createCodingAgent({
  cwd: process.cwd(),
  model,
  approve: askMe,
  sessions: ".sessions",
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
node agent.ts "the tests are failing, find out why and fix it"   # Node 22.18+ runs TypeScript; or: bun agent.ts
```

The project's `package.json` needs `"type": "module"`. The `grep` tool needs
[ripgrep](https://github.com/BurntSushi/ripgrep) on `PATH`; on Windows, `bash`
uses Git Bash, found through `git`.

Who answers the questions is one option:

```ts
createCodingAgent({ cwd, model, approve: askMe });                 // you answer
createCodingAgent({ cwd, model, mode: "auto", approve: askMe });   // a model answers first, and asks you when unsure
createCodingAgent({ cwd, model, mode: "yolo" });                   // nobody is asked; deny rules still hold
```

This agent reads no file it was not given. Pass `config: "trusted"` to have it
read `~/.wraith/config.json` and `AGENTS.md`, yours and the project's;
`"untrusted"` reads only yours.

Pass `session: "<id>"` to continue a conversation after a restart. Ask for
parallel work and you get it: "run the whole suite in the background, and have a
sub-agent review `src/` meanwhile" starts both, and each one's end wakes the
agent with its result.

## Replace any piece

**Your own tool.** A schema and a function, beside the built-in ones:

```ts
const deploy = defineTool({
  name: "deploy",
  description: "Deploy the current branch to staging.",
  danger: "exec",
  inputSchema: z.object({ service: z.string() }),
  execute: async ({ service }) => ({ url: await deployToStaging(service) }),
});

const agent = await createCodingAgent({ cwd, model, approve: askMe, tools: [deploy] });
```

**Your own rules.** What runs without asking, what is never allowed:

```ts
const agent = await createCodingAgent({
  cwd, model, approve: askMe,
  overrides: {
    permissions: {
      workspaceWrites: "allow", // edits inside cwd go through; commands still ask
      rules: [
        { tool: "bash", command: "git *", decision: "allow" },
        { path: ".env*", decision: "deny" },
      ],
    },
  },
});
```

A denial goes back to the model as the tool's result, so it takes another route
instead of the run ending.

**Sessions in your database.** Six methods over your storage, and the journal,
resume and compaction work on it unchanged:

```ts
const agent = await createCodingAgent({
  cwd, model, approve: askMe,
  sessions: createSessionStore(postgresBackend), // create, append, read, ends, list, delete
});
```

**Your own agent from the same parts.** `createCodingAgent` composes
`@wraith-ai/core`; nothing in it is private. Take the pieces you want:

```ts
const tools = await createToolRegistry({
  tools: [builtinToolSource(), deploy],
  cwd,
  policy: createPermissionPolicy({ mode: "ask", rules: [{ tool: "read_file", decision: "allow" }] }, { cwd }),
  approval: askMe,
});

const chat = createConversation({
  agent: createAgent({ model, tools }),
  store: createFileSessionStore({ dir: ".sessions" }),
});

await chat.send("what does this project do?");
```

The `wraith` CLI in this repository is built that way.

## Where to go next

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

Models: OpenRouter, or any OpenAI-compatible endpoint, including local ones
(Ollama, vLLM). OpenRouter models come with their window and prices; a local
model's window is yours to give, or the conversation is never compacted:

```ts
const model = openaiCompatible({ name: "ollama", baseURL: "http://localhost:11434/v1" })
  .model("qwen3", { contextLimit: 32_000 });
```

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
how the code is laid out and why. Before a pull request, read
[`CONTRIBUTING.md`](./CONTRIBUTING.md).

## Licence

[MIT](./LICENSE)
