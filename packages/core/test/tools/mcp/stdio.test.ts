import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../../src/tools/define";
import type { McpServerConfig } from "../../../src/tools/mcp/config";
import { createMcpServers, type McpServers } from "../../../src/tools/mcp/servers";

/**
 * A real server process through our transport: the part the SDK's own would
 * have done differently, and the part that leaks processes when it is wrong.
 */

const SERVER = join(import.meta.dir, "fake-server-main.ts");
const BUN = process.execPath;

const dirs: string[] = [];
const open: McpServers[] = [];
afterEach(async () => {
  for (const mcp of open.splice(0)) await mcp.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "wraith-mcp-"));
  dirs.push(dir);
  return dir;
}

function servers(configs: Record<string, McpServerConfig>, cwd = scratch(), env: Record<string, string | undefined> = {}) {
  const mcp = createMcpServers(configs, { cwd, env: { ...process.env, ...env } });
  open.push(mcp);
  return mcp;
}

const context: ToolContext = {
  cwd: "/workspace",
  signal: new AbortController().signal,
  logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
  sessionId: "s",
  runId: "r",
  showChange: () => {},
  attach: () => {},
};

async function call(mcp: McpServers, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const tool = (await mcp.toolSource().list()).find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`no tool ${name}: ${JSON.stringify(mcp.status())}`);
  return tool.execute(args, context);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("a server that is a process", () => {
  test("answers over its stdin and stdout, started where it was told", async () => {
    const cwd = scratch();
    const mcp = servers({ fake: { command: BUN, args: [SERVER] } }, cwd);
    await mcp.settled();

    expect(mcp.status()[0]).toMatchObject({ state: "connected", tools: 3 });
    expect(await call(mcp, "fake__echo", { text: "hi" })).toBe("echo: hi");
    expect(String(await call(mcp, "fake__cwd")).toLowerCase()).toBe(cwd.toLowerCase());
  }, 30_000);

  test("gets the system's few variables and its own, and none of the host's keys", async () => {
    const mcp = servers(
      { fake: { command: BUN, args: [SERVER], env: { OWN_SETTING: "yes" } } },
      scratch(),
      { OPENROUTER_API_KEY: "sk-host-secret" },
    );
    await mcp.settled();

    const names = String(await call(mcp, "fake__env")).split(",");
    expect(names).toContain("OWN_SETTING");
    expect(names).not.toContain("OPENROUTER_API_KEY");
  }, 30_000);

  test("a line on stdout that is not JSON costs that line, not the connection", async () => {
    const mcp = servers({ fake: { command: BUN, args: [SERVER, "--noise"] } });
    await mcp.settled();

    expect(mcp.status()[0]?.state).toBe("connected");
  }, 30_000);

  test("a command that is not there says so", async () => {
    const mcp = servers({ gone: { command: "wraith-no-such-mcp-server" } });
    await mcp.settled();

    expect(mcp.status()[0]).toMatchObject({ state: "failed" });
    expect(mcp.status()[0]?.error).toContain('Could not find "wraith-no-such-mcp-server"');
  }, 30_000);

  test("a server that dies at start leaves its last words in the reason", async () => {
    const mcp = servers({ fake: { command: BUN, args: [SERVER, "--die", "DATABASE_URL is not set"] } });
    await mcp.settled();

    expect(mcp.status()[0]?.state).toBe("failed");
    expect(mcp.status()[0]?.error).toContain("DATABASE_URL is not set");
  }, 30_000);

  test("closing stops what the server started too", async () => {
    const pidFile = join(scratch(), "child.pid");
    const mcp = servers({ fake: { command: BUN, args: [SERVER, "--child", pidFile] } });
    await mcp.settled();
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);

    await mcp.close();

    await until(() => !alive(child));
  }, 30_000);

  test.if(process.platform === "win32")("a batch file found on PATH starts through cmd.exe", async () => {
    const bin = scratch();
    writeFileSync(join(bin, "fake-mcp.cmd"), `@"${BUN}" "${SERVER}" %*\r\n`);
    const mcp = servers({ fake: { command: "fake-mcp", args: ["--noise"] } }, scratch(), {
      PATH: `${bin};${process.env["PATH"] ?? ""}`,
    });
    await mcp.settled();

    expect(mcp.status()[0]).toMatchObject({ state: "connected", tools: 3 });
    expect(await call(mcp, "fake__echo", { text: "a & b" })).toBe("echo: a & b");
  }, 30_000);
});
