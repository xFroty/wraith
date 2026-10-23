import { describe, expect, test } from "bun:test";
import { envValue, planSpawn, serverEnvironment } from "../../../src/tools/mcp/command";

const files = (...paths: string[]) => {
  const known = new Set(paths.map((path) => path.toLowerCase()));
  return (path: string) => known.has(path.toLowerCase());
};

const windows = (...paths: string[]) => ({ platform: "win32" as const, isFile: files(...paths) });

const env = {
  Path: "C:\\Windows\\system32;C:\\Program Files\\nodejs",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  ComSpec: "C:\\Windows\\system32\\cmd.exe",
};

describe("starting a server's command on Windows", () => {
  test("a batch file found on PATH goes through cmd.exe, quoted for it", () => {
    const plan = planSpawn("npx", ["-y", "@upstash/context7-mcp"], env, windows("C:\\Program Files\\nodejs\\npx.cmd"));

    expect(plan.file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(plan.verbatim).toBe(true);
    expect(plan.args).toEqual([
      "/d",
      "/s",
      "/c",
      '"C:\\Program^ Files\\nodejs\\npx.CMD ^"-y^" ^"@upstash/context7-mcp^""',
    ]);
    expect(plan.commandLine).toBe(`C:\\Windows\\system32\\cmd.exe ${plan.args.join(" ")}`);
  });

  test("an argument's quotes and the shell's characters stay the server's", () => {
    const plan = planSpawn("tool", ['say "hi" & exit'], env, windows("C:\\Windows\\system32\\tool.cmd"));
    expect(plan.args[3]).toBe('"C:\\Windows\\system32\\tool.CMD ^"say^ \\^"hi\\^"^ ^&^ exit^""');
  });

  test("npm's own shims are escaped twice, as they read their arguments twice", () => {
    const plan = planSpawn(
      "C:\\repo\\node_modules\\.bin\\server",
      ["a&b"],
      env,
      windows("C:\\repo\\node_modules\\.bin\\server.cmd"),
    );
    expect(plan.args[3]).toContain("^^^\"a^^^&b^^^\"");
  });

  test("a program goes straight to the system, found with its extension", () => {
    const plan = planSpawn("uvx", ["postgres-mcp"], env, windows("C:\\Windows\\system32\\uvx.exe"));

    // PATHEXT's spelling: Windows does not care, and neither does the shell.
    expect(plan.file).toBe("C:\\Windows\\system32\\uvx.EXE");
    expect(plan.args).toEqual(["postgres-mcp"]);
    expect(plan.verbatim).toBe(false);
  });

  test("a name nothing on PATH answers to is left for the system to refuse", () => {
    const plan = planSpawn("nope", [], env, windows());
    expect(plan.file).toBe("nope");
  });
});

describe("starting a server's command elsewhere", () => {
  test("the name goes to the system as it is", () => {
    const plan = planSpawn("npx", ["-y", "x"], {}, { platform: "linux", isFile: () => false });
    expect(plan).toMatchObject({ file: "npx", args: ["-y", "x"], verbatim: false });
  });
});

describe("a server's environment", () => {
  test("carries a few system variables and its own, never the host's keys", () => {
    const result = serverEnvironment(
      { HOME: "/home/me", PATH: "/usr/bin", OPENROUTER_API_KEY: "sk-secret", SHELL: "() { evil; }" },
      { DB_URL: "postgres://x" },
      "linux",
    );

    expect(result).toEqual({ HOME: "/home/me", PATH: "/usr/bin", DB_URL: "postgres://x" });
  });

  test("its own setting beats an inherited one", () => {
    expect(serverEnvironment({ PATH: "/usr/bin" }, { PATH: "/opt/bin" }, "linux").PATH).toBe("/opt/bin");
  });

  test("Windows reads names without regard to case", () => {
    expect(envValue({ Path: "C:\\x" }, "PATH", "win32")).toBe("C:\\x");
    expect(envValue({ Path: "/x" }, "PATH", "linux")).toBeUndefined();
  });
});
