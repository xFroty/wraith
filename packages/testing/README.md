# @wraith-ai/testing

Test helpers for code built on [`@wraith-ai/core`](https://www.npmjs.com/package/@wraith-ai/core):
scripted models that answer a fixed sequence of steps, tool runners that record
what they were asked, a fake terminal, temporary directories, and
`sessionBackendContract`, the suite a session backend of your own must pass.

```bash
npm i -D @wraith-ai/testing
```

```ts
import { createAgent, createSession, run } from "@wraith-ai/core";
import { collect, scriptedModel, testModel } from "@wraith-ai/testing";

const scripted = scriptedModel([{ text: "hello" }]);
const agent = createAgent({ model: testModel(scripted.model) });
const { types } = await collect(run(agent, { session: createSession("s1"), prompt: "hi" }));
// types: ["run-start", "step-start", …, "run-finish"]
```

MIT
