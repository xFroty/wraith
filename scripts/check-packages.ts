#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Installs the tarballs `scripts/packages.ts` made into an empty project, as a
 * user would, and uses them from plain Node: every entry point is imported, an
 * agent runs a turn and a coding agent calls a real tool, a TypeScript
 * consumer with `module: nodenext` typechecks against the declarations, and
 * every source map points at a file that was installed with it.
 *
 * Not a test under `bun test`: it installs the dependencies from the registry,
 * and the suite never touches the network. Bun runs the workspace from source,
 * so without this nothing checks what Node gets.
 */

const repoRoot = resolve(import.meta.dir, "..");
const outRoot = join(repoRoot, ".packages");

function sh(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  if (result.stdout.trim() !== "") process.stdout.write(result.stdout);
}

const SMOKE = `
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CORE_VERSION, configSchema, createAgent, createSession, registryFromConfig, run } from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";
import { openaiCompatible } from "@wraith-ai/core/providers/openai-compatible";
import { openaiCodex } from "@wraith-ai/core/providers/openai-codex";
import { capabilitySnapshot } from "@wraith-ai/core/snapshot";
import { createCodingAgent } from "@wraith-ai/agents";
import { collect, scriptedModel, testModel } from "@wraith-ai/testing";

const version = process.argv[2];
assert.equal(CORE_VERSION, version, "the version was not injected");
for (const factory of [openrouter, openaiCompatible, openaiCodex]) assert.equal(typeof factory, "function");
const snapshot = capabilitySnapshot();
console.log("snapshot models:", snapshot === undefined ? 0 : Object.keys(snapshot.byModel).length);
if (snapshot !== undefined) {
  // A model made in code reads the bundled table: the README's own example knows its window.
  const [id, info] = Object.entries(snapshot.byProvider.openrouter ?? {}).find(([, row]) => row.contextLimit) ?? [];
  assert.ok(id, "the snapshot has no openrouter table");
  assert.equal(openrouter({ apiKey: "x" }).model(id).contextLimit, info.contextLimit, "openrouter() read no window");
  console.log("openrouter() window:", id, info.contextLimit);
  // The config's registry, given no catalog, loads the same table on demand.
  const registry = registryFromConfig(configSchema.parse({ providers: { openrouter: { type: "openrouter", apiKey: "x" } } }));
  assert.equal((await registry.resolve("openrouter:" + id)).contextLimit, info.contextLimit, "registryFromConfig read no window");
}

const plain = scriptedModel([{ text: "hello from node" }]);
const agent = createAgent({ model: testModel(plain.model) });
const turn = await collect(run(agent, { session: createSession("s1"), prompt: "hi" }));
assert.equal(turn.types.at(-1), "run-finish");

const cwd = mkdtempSync(join(tmpdir(), "wraith-node-ws-"));
const home = mkdtempSync(join(tmpdir(), "wraith-node-home-"));
writeFileSync(join(cwd, "AGENTS.md"), "Use node.");
const coding = scriptedModel([
  { toolCalls: [{ toolCallId: "c1", toolName: "list_dir", input: { path: "." } }] },
  { text: "done" },
]);
const preset = await createCodingAgent({
  cwd,
  model: testModel(coding.model),
  env: { WRAITH_HOME: home, PATH: process.env.PATH },
  config: "trusted",
});
await preset.conversation.send("what is here?");
await preset.close();
assert.match(JSON.stringify(coding.calls[1]), /AGENTS\\.md/, "the tool did not run");
assert.match(JSON.stringify(coding.calls[0]), /Use node\\./, "AGENTS.md was not sent");
console.log("node", process.version, "ok");
`;

const CONSUMER = `
import { createAgent, createConversation, type ConversationEvent } from "@wraith-ai/core";
import { openrouter } from "@wraith-ai/core/providers/openrouter";
import { createCodingAgent, type CodingAgent } from "@wraith-ai/agents";
import { scriptedModel, testModel } from "@wraith-ai/testing";

const model = openrouter({ apiKey: "x" }).model("vendor/model");
const chat = createConversation({ agent: createAgent({ model }) });
chat.subscribe((event: ConversationEvent) => void event.type);
const coding: Promise<CodingAgent> = createCodingAgent({ cwd: ".", model: testModel(scriptedModel([]).model) });
void coding;
`;

/** Each installed package's maps, each source of which must exist on disk. */
function checkSourceMaps(nodeModules: string): void {
  let maps = 0;
  for (const name of readdirSync(join(nodeModules, "@wraith-ai"))) {
    const dist = join(nodeModules, "@wraith-ai", name, "dist");
    for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".map")) continue;
      const file = join(entry.parentPath, entry.name);
      const { sources } = JSON.parse(readFileSync(file, "utf8")) as { sources: string[] };
      for (const source of sources) {
        if (!existsSync(resolve(dirname(file), source))) throw new Error(`${file}: ${source} was not installed`);
      }
      maps += 1;
    }
  }
  process.stdout.write(`source maps: ${String(maps)}, every source installed\n`);
}

function main(): void {
  const version = (JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string }).version;
  const tarballs = readFileSync(join(outRoot, "tarballs.txt"), "utf8").trim().split("\n");
  const dir = mkdtempSync(join(tmpdir(), "wraith-packages-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
    process.stdout.write(`installing into ${dir}\n`);
    sh("npm", ["install", "--no-audit", "--no-fund", "--silent", ...tarballs, "typescript@5", "@types/node@22"], dir);

    checkSourceMaps(join(dir, "node_modules"));

    writeFileSync(join(dir, "smoke.mjs"), SMOKE);
    sh("node", ["smoke.mjs", version], dir);

    writeFileSync(join(dir, "consumer.ts"), CONSUMER);
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        // skipLibCheck as `tsc --init` writes it: the AI SDK's own declarations need
        // `@types/json-schema`, which it does not depend on.
        compilerOptions: {
          module: "nodenext",
          target: "es2023",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["node"],
        },
        files: ["consumer.ts"],
      }),
    );
    sh("npx", ["tsc", "-p", "."], dir);
    process.stdout.write("tsc nodenext: ok\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
