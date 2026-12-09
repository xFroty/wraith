import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeTrust } from "@wraith-ai/core";
import { type FakeProvider, type Scripted, startFakeProvider } from "./fake-provider";

/**
 * L5 — `wraith rpc` as a client drives it: a spawned process, commands written
 * to its stdin over time, and the real SDK against a scripted endpoint.
 */

const entrypoint = resolve(import.meta.dir, "..", "src", "main.ts");
const WAIT_MS = 15_000;

interface Line {
  type: string;
  [field: string]: unknown;
}

interface Client {
  /** Writes one command as a JSON line, or a raw line when given a string. */
  send(command: Record<string, unknown> | string): void;
  /** The next line, from where the last call stopped, that matches. */
  next(match: (line: Line) => boolean): Promise<Line>;
  /** Closes stdin and resolves with the exit code and every line not yet read. */
  close(): Promise<{ code: number; rest: Line[] }>;
  stderr(): Promise<string>;
}

interface Harness {
  workspace: string;
  home: string;
  provider: FakeProvider;
  start(args?: string[]): Client;
  run(args: string[]): Promise<{ stdout: string; stderr: string; code: number }>;
  cleanup(): Promise<void>;
}

function spawnWraith(workspace: string, home: string, args: string[]) {
  return Bun.spawn(["bun", "run", entrypoint, ...args], {
    cwd: workspace,
    env: { ...process.env, WRAITH_HOME: home, LOCAL_API_KEY: "not-checked", NO_COLOR: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

function client(proc: ReturnType<typeof spawnWraith>): Client {
  const lines: Line[] = [];
  let read = 0;
  let notify: (() => void) | undefined;
  let finished = false;

  const pump = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    const reader = proc.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const text = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (text !== "") lines.push(JSON.parse(text) as Line);
        newline = buffer.indexOf("\n");
      }
      notify?.();
    }
    finished = true;
    notify?.();
  })();

  return {
    send(command) {
      proc.stdin.write(`${typeof command === "string" ? command : JSON.stringify(command)}\n`);
      void proc.stdin.flush();
    },
    async next(match) {
      const deadline = Date.now() + WAIT_MS;
      for (;;) {
        while (read < lines.length) {
          const line = lines[read++] as Line;
          if (match(line)) return line;
        }
        if (finished) throw new Error("stdout closed before the expected line");
        if (Date.now() > deadline) throw new Error(`timed out; read ${JSON.stringify(lines)}`);
        await new Promise<void>((wake) => {
          notify = wake;
          setTimeout(wake, 200);
        });
      }
    },
    async close() {
      void proc.stdin.end();
      const code = await proc.exited;
      await pump;
      return { code, rest: lines.slice(read) };
    },
    stderr: () => new Response(proc.stderr).text(),
  };
}

async function harness(script: readonly Scripted[]): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), "wraith-rpc-"));
  const home = mkdtempSync(join(tmpdir(), "wraith-rpc-home-"));
  const provider = await startFakeProvider(script);

  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture" }), "utf8");
  mkdirSync(join(workspace, ".wraith"), { recursive: true });
  writeFileSync(
    join(workspace, ".wraith", "config.json"),
    JSON.stringify({
      providers: { local: { type: "openai-compatible", baseURL: provider.baseURL } },
      defaultModel: "local:test-model",
      capabilities: { source: "off" },
      compaction: { enabled: false },
    }),
    "utf8",
  );
  writeTrust(home, workspace, "trusted");

  return {
    workspace,
    home,
    provider,
    start: (args = []) => client(spawnWraith(workspace, home, ["rpc", ...args])),
    async run(args) {
      const proc = spawnWraith(workspace, home, args);
      void proc.stdin.end();
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    },
    async cleanup() {
      await provider.close();
      rmSync(workspace, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

let active: Harness | undefined;
let running: Client | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  await active?.cleanup();
  active = undefined;
});

const is =
  (type: string, fields: Record<string, unknown> = {}) =>
  (line: Line): boolean =>
    line.type === type && Object.entries(fields).every(([key, value]) => line[key] === value);

const writeOut = { toolCall: { name: "write_file", arguments: { path: "out.txt", content: "x" } } };

describe("wraith rpc", () => {
  test("holds one conversation across turns, answers each command, and ends when stdin closes", async () => {
    active = await harness([{ text: "first answer" }, { text: "second answer" }]);
    const rpc = active.start();

    const ready = await rpc.next(is("ready"));
    expect(ready.resumed).toBe(false);

    rpc.send({ id: 1, type: "prompt", text: "one" });
    expect(await rpc.next(is("response"))).toMatchObject({ id: 1, command: "prompt", ok: true, queued: false });
    const started = await rpc.next(is("run-start"));
    expect(started.sessionId).toBe(ready.sessionId);
    await rpc.next(is("turn-end"));

    rpc.send({ id: "two", type: "prompt", text: "two" });
    expect(await rpc.next(is("response"))).toMatchObject({ id: "two", ok: true });
    await rpc.next(is("turn-end"));

    // The second request carries the first turn: one conversation, not two runs.
    expect(JSON.stringify(active.provider.requests[1])).toContain("first answer");

    const { code } = await rpc.close();
    expect(code).toBe(0);

    const listed = await active.run(["sessions", "--source", "rpc"]);
    expect(listed.stdout).toContain(ready.sessionId as string);
  });

  test("a question goes out as an event, and the client's answer decides it as the user", async () => {
    active = await harness([writeOut, { text: "written" }]);
    const rpc = (running = active.start());

    rpc.send({ type: "prompt", text: "write a file" });
    const question = await rpc.next(is("tool-approval-request"));
    rpc.send({ id: "a", type: "approval", approvalId: question.approvalId, decision: "approved" });

    expect(await rpc.next(is("response"))).toMatchObject({ id: "a", command: "approval", ok: true });
    const resolved = await rpc.next(is("tool-approval-resolved"));
    expect(resolved).toMatchObject({ decision: "approved", decidedBy: "user" });
    await rpc.next(is("turn-end"));
    expect(existsSync(join(active.workspace, "out.txt"))).toBe(true);
  });

  test("a refusal keeps the client's reason, and the model hears it", async () => {
    active = await harness([writeOut, { text: "understood" }]);
    const rpc = (running = active.start());

    rpc.send({ type: "prompt", text: "write a file" });
    const question = await rpc.next(is("tool-approval-request"));
    rpc.send({ type: "approval", approvalId: question.approvalId, decision: "denied", reason: "not today" });

    const resolved = await rpc.next(is("tool-approval-resolved"));
    expect(resolved).toMatchObject({ decision: "denied", decidedBy: "user", reason: "not today" });
    await rpc.next(is("turn-end"));
    expect(existsSync(join(active.workspace, "out.txt"))).toBe(false);
    expect(JSON.stringify(active.provider.requests[1])).toContain("not today");
  });

  test("a line it cannot carry out is answered with a reason, and the conversation goes on", async () => {
    active = await harness([{ text: "still here" }]);
    const rpc = (running = active.start());
    await rpc.next(is("ready"));

    const refusals: [Record<string, unknown> | string, Record<string, unknown>][] = [
      ["not json", { code: "rpc/parse" }],
      [{ id: "b", type: "dance" }, { code: "rpc/unknown-command" }],
      [{ id: "c", type: "prompt" }, { code: "rpc/invalid" }],
      [{ id: "d", type: "approval", approvalId: "approval-x", decision: "approved" }, { code: "rpc/unknown-approval" }],
      [{ id: "e", type: "approval", approvalId: "approval-x", decision: "maybe" }, { code: "rpc/invalid" }],
      [{ id: "f", type: "prompt", text: "look", images: ["missing.png"] }, { code: "rpc/invalid" }],
      [{ id: "g", type: "prompt", text: "look", images: ["package.json"] }, { code: "attachment/unsupported-type" }],
    ];
    for (const [command, error] of refusals) {
      rpc.send(command);
      const response = await rpc.next(is("response"));
      expect(response.ok).toBe(false);
      expect(response.error).toMatchObject(error);
      if (typeof command !== "string") expect(response.id).toBe(command.id);
    }

    rpc.send({ id: "h", type: "prompt", text: "hello" });
    expect(await rpc.next(is("response"))).toMatchObject({ id: "h", ok: true });
    await rpc.next(is("turn-end"));
    expect(active.provider.requests).toHaveLength(1);
  });

  test("a prompt sent during a turn waits for it, and a steer goes into it", async () => {
    active = await harness([writeOut, { text: "after the steer" }, { text: "the queued one" }]);
    const rpc = (running = active.start());

    rpc.send({ type: "prompt", text: "write a file" });
    const question = await rpc.next(is("tool-approval-request"));

    rpc.send({ id: "q", type: "prompt", text: "queued prompt" });
    expect(await rpc.next(is("response"))).toMatchObject({ id: "q", ok: true, queued: true });
    rpc.send({ id: "s", type: "steer", text: "steered line" });
    expect(await rpc.next(is("response"))).toMatchObject({ id: "s", ok: true, started: false });

    rpc.send({ type: "approval", approvalId: question.approvalId, decision: "approved" });
    await rpc.next(is("turn-end"));
    await rpc.next(is("turn-end"));

    expect(JSON.stringify(active.provider.requests[1])).toContain("steered line");
    expect(JSON.stringify(active.provider.requests[1])).not.toContain("queued prompt");
    expect(JSON.stringify(active.provider.requests[2])).toContain("queued prompt");
  });

  test("abort refuses the waiting question in the user's name and ends the turn", async () => {
    active = await harness([writeOut, { text: "never asked for" }]);
    const rpc = (running = active.start());

    rpc.send({ type: "prompt", text: "write a file" });
    await rpc.next(is("tool-approval-request"));
    rpc.send({ id: "x", type: "abort" });

    expect(await rpc.next(is("response"))).toMatchObject({ id: "x", ok: true, cancelled: true });
    const resolved = await rpc.next(is("tool-approval-resolved"));
    expect(resolved).toMatchObject({ decision: "denied", decidedBy: "user" });
    expect(resolved.reason).toContain("cancelled");
    const ended = await rpc.next(is("turn-end"));
    expect((ended.result as { reason: string }).reason).toBe("aborted");
    expect(existsSync(join(active.workspace, "out.txt"))).toBe(false);
  });

  test("closing stdin while a question waits cancels the turn, and nobody is recorded as answering", async () => {
    active = await harness([writeOut, { text: "never asked for" }]);
    const rpc = active.start();

    rpc.send({ type: "prompt", text: "write a file" });
    const question = await rpc.next(is("tool-approval-request"));
    const { code, rest } = await rpc.close();

    expect(code).toBe(0);
    const resolved = rest.find(is("tool-approval-resolved", { approvalId: question.approvalId }));
    expect(resolved).toMatchObject({ decision: "denied", decidedBy: "unattended" });
    const ended = rest.find(is("turn-end"));
    expect((ended?.result as { reason: string }).reason).toBe("aborted");
    expect(existsSync(join(active.workspace, "out.txt"))).toBe(false);

    // The log is closed: the next process picks the conversation up where it stopped.
    const again = (running = active.start(["--continue"]));
    expect(await again.next(is("ready"))).toMatchObject({ resumed: true });
  });

  test("takes no prompt argument: prompts come on stdin", async () => {
    active = await harness([]);
    const { code, stderr } = await active.run(["rpc", "hello"]);
    expect(code).toBe(2);
    expect(stderr).toContain("prompt argument");
  });
});
