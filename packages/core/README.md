# @wraith-ai/core

A general-purpose AI agent as a library: the tool loop, any
[AI SDK](https://ai-sdk.dev) provider, file, shell and web tools, permissions
and approvals, sessions that resume exactly, compaction, background tasks,
sub-agents and MCP servers. It emits typed events and knows nothing about a
terminal, so the same agent runs in a CLI, behind a server or under an eval
harness. Runs on Node 22+ and Bun.

```bash
npm i @wraith-ai/core
```

```ts
import { createAgent, createConversation } from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";

const model = openrouter({ apiKey: process.env.OPENROUTER_API_KEY ?? "" }).model("anthropic/claude-opus-5");
const chat = createConversation({ agent: createAgent({ model }) });

chat.subscribe((event) => {
  if (event.type === "text-delta") process.stdout.write(event.text);
});
await chat.send("What is a prompt cache?");
```

Entry points:

| Import | What |
| --- | --- |
| `@wraith-ai/core` | the agent, tools, permissions, sessions, config; loads no vendor SDK |
| `@wraith-ai/core/providers/openrouter` | OpenRouter |
| `@wraith-ai/core/providers/openai-compatible` | any OpenAI-shaped endpoint: vLLM, Ollama, a gateway |
| `@wraith-ai/core/providers/openai-codex` | a ChatGPT subscription, by sign-in |
| `@wraith-ai/core/snapshot` | the model catalog as of the release, for prices and windows offline |

A whole coding agent in one call is [`@wraith-ai/agents`](https://www.npmjs.com/package/@wraith-ai/agents).

The guide, with the rules the types do not tell you:
the [using-wraith skill](https://github.com/xFroty/wraith/blob/main/wraith-skills/using-wraith/SKILL.md).
Programs that compile: [examples](https://github.com/xFroty/wraith/tree/main/examples).

MIT
