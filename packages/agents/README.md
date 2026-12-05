# @wraith-ai/agents

Ready-made agents built on [`@wraith-ai/core`](https://www.npmjs.com/package/@wraith-ai/core).
`createCodingAgent` is the agent the `wraith` command runs, without the
terminal: file, shell and web tools, background tasks, sub-agents, the MCP
servers the config names, compaction, an approval mode, and the user's and a
trusted project's AGENTS.md. Runs on Node 22+ and Bun.

```bash
npm i @wraith-ai/agents
```

```ts
import { createCodingAgent } from "@wraith-ai/agents";

const agent = await createCodingAgent({
  cwd: "/work/repo",
  model: "openrouter:anthropic/claude-opus-5",
  mode: "ask",                       // "ask" | "auto" | "yolo"
  approve: async () => "denied",     // who answers what the policy leaves open
  config: "remembered",              // read ~/.wraith and the project as `wraith trust` decided
});

agent.conversation.subscribe((event) => {
  if (event.type === "text-delta") process.stdout.write(event.text);
});
await agent.conversation.send("make the failing test pass");
await agent.close();
```

`grep` needs [ripgrep](https://github.com/BurntSushi/ripgrep) on `PATH`.

What each option does, and what is read from disk when:
the [using-wraith skill](https://github.com/xFroty/wraith/blob/main/wraith-skills/using-wraith/SKILL.md#a-coding-agent-in-one-call).

MIT
