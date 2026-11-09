import { describe, expect, test } from "bun:test";
import { configSchema } from "../../../src/config/schema";
import { checkMcpServer, DEFAULT_MCP_CALL_TIMEOUT_MS, expandVariables } from "../../../src/tools/mcp/config";

const env = { GITHUB_TOKEN: "ghp_secret", EMPTY: "" };

describe("an MCP server entry", () => {
  test("with a command is a process", () => {
    const check = checkMcpServer("context7", { command: "npx", args: ["-y", "@upstash/context7-mcp"] }, env);

    expect(check).toEqual({
      kind: "ok",
      server: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: {},
        cwd: undefined,
        timeoutMs: DEFAULT_MCP_CALL_TIMEOUT_MS,
      },
    });
  });

  test("with a URL is a server somebody else runs, its headers filled in", () => {
    const check = checkMcpServer(
      "github",
      { url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } },
      env,
    );

    expect(check.kind).toBe("ok");
    if (check.kind !== "ok" || check.server.transport !== "http") throw new Error("not http");
    expect(check.server.url.href).toBe("https://api.githubcopilot.com/mcp/");
    expect(check.server.headers).toEqual({ Authorization: "Bearer ghp_secret" });
    expect(check.server.oauth).toEqual({});
  });

  test("with a client of its own for signing in, the secret filled in from the environment", () => {
    const check = checkMcpServer(
      "github",
      { url: "https://example.com/mcp", oauth: { clientId: "Iv1.abc", clientSecret: "${GITHUB_TOKEN}", callbackPort: 8765 } },
      env,
    );

    if (check.kind !== "ok" || check.server.transport !== "http") throw new Error("not http");
    expect(check.server.oauth).toEqual({ clientId: "Iv1.abc", clientSecret: "ghp_secret", callbackPort: 8765 });
  });

  test("turned off is off, whatever else it lacks", () => {
    expect(checkMcpServer("github", { enabled: false }, env)).toEqual({ kind: "disabled" });
  });

  test.each([
    ["both a command and a URL", { command: "x", url: "https://example.com/mcp" }, "not both"],
    ["neither", {}, '"command" or "url"'],
    ["SSE", { type: "sse", url: "https://example.com/sse" }, "SSE"],
    ["an unknown transport", { type: "ws", url: "wss://example.com" }, "Unknown transport"],
    ["a working directory for a URL", { url: "https://example.com/mcp", cwd: "tools" }, '"cwd"'],
    ["headers for a command", { command: "x", headers: { a: "b" } }, '"headers"'],
    ["a sign-in for a command", { command: "x", oauth: { callbackPort: 8765 } }, '"oauth"'],
    ["a client secret without its client", { url: "https://example.com/mcp", oauth: { clientSecret: "s" } }, '"oauth.clientId"'],
    ["a URL that is not one", { url: "not a url" }, "is not a URL"],
    ["a URL that is not http", { url: "file:///etc/passwd" }, "not an http"],
    ["a variable nobody set", { command: "x", env: { KEY: "${MISSING_KEY}" } }, "MISSING_KEY"],
  ])("is refused with a reason for %s", (_, entry, reason) => {
    const check = checkMcpServer("server", entry, env);
    expect(check.kind).toBe("invalid");
    expect(check.kind === "invalid" ? check.reason : "").toContain(reason);
  });

  test("a name that would not survive in a tool name is refused", () => {
    const check = checkMcpServer("my server", { command: "x" }, env);
    expect(check.kind).toBe("invalid");
  });
});

describe("expanding variables", () => {
  test("fills in a set variable, and a fallback for one that is not", () => {
    expect(expandVariables("${GITHUB_TOKEN}/${HOST:-localhost}", env)).toBe("ghp_secret/localhost");
  });

  test("treats an empty variable as not set", () => {
    expect(expandVariables("${EMPTY:-default}", env)).toBe("default");
  });

  test("leaves a bare dollar alone", () => {
    expect(expandVariables("$HOME and $", env)).toBe("$HOME and $");
  });
});

describe("the config schema", () => {
  test("knows no servers by default", () => {
    expect(configSchema.parse({}).mcpServers).toEqual({});
  });

  test("keeps an entry as written, for the check at start", () => {
    const parsed = configSchema.parse({ mcpServers: { github: { url: "https://x/mcp", enabled: true } } });
    expect(parsed.mcpServers).toEqual({ github: { url: "https://x/mcp", enabled: true } });
  });
});
