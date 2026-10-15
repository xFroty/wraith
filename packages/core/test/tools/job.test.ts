import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, type TempDir } from "@wraith-ai/testing";
import { runProcess } from "../../src/tools/bin";
import { jobRunner, quoteWindowsArg, windowsCommandLine, type JobRunnerDeps } from "../../src/tools/job";
import { findBash } from "../../src/tools/shell/find-bash";

/**
 * L3 — a stop that takes the whole tree on Windows. The cases that matter run
 * a real server behind a script, because a program started directly kept its
 * parent link and passed with `taskkill /t` alone.
 */

let tmp: TempDir | undefined;

afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

describe("the command line the helper is given", () => {
  test("is quoted the way libuv quotes, so it arrives unchanged", () => {
    expect(quoteWindowsArg("")).toBe('""');
    expect(quoteWindowsArg("plain")).toBe("plain");
    expect(quoteWindowsArg("two words")).toBe('"two words"');
    expect(quoteWindowsArg('say "hi"')).toBe('"say \\"hi\\""');
    // Backslashes count only before a quote, the closing one included.
    expect(quoteWindowsArg("C:\\a dir\\")).toBe('"C:\\a dir\\\\"');
    expect(quoteWindowsArg('a\\"b c')).toBe('"a\\\\\\"b c"');
    expect(quoteWindowsArg("C:\\no\\spaces")).toBe("C:\\no\\spaces");
  });

  test("puts the program first, quoted like any argument", () => {
    expect(windowsCommandLine("C:\\Program Files\\Git\\bin\\bash.exe", ["-c", "npm run dev"])).toBe(
      '"C:\\Program Files\\Git\\bin\\bash.exe" -c "npm run dev"',
    );
  });
});

describe("the helper, or why there is none", () => {
  const windows = (over: Partial<JobRunnerDeps>): JobRunnerDeps => ({
    platform: "win32",
    findCompiler: async () => "csc.exe",
    compile: async () => undefined,
    probe: async () => true,
    ...over,
  });

  test("is not needed off Windows", async () => {
    expect(await jobRunner(undefined, windows({ platform: "linux" }))).toEqual({
      mode: "off",
      reason: "only Windows needs it",
    });
  });

  test("says so when the machine has no compiler, or the compiler refuses", async () => {
    tmp = makeTempDir("wraith-job-");
    const none = await jobRunner(tmp.path, windows({ findCompiler: async () => undefined }));
    expect(none).toMatchObject({ mode: "off", reason: expect.stringContaining("no C# compiler") });

    const refused = await jobRunner(tmp.path, windows({ compile: async () => "error CS0001: nope" }));
    expect(refused).toMatchObject({ mode: "off", reason: expect.stringContaining("error CS0001") });
  });

  test("is off when it cannot run, so no call goes through a blocked file", async () => {
    tmp = makeTempDir("wraith-job-");
    const blocked = await jobRunner(tmp.path, windows({ probe: async () => false }));
    expect(blocked).toMatchObject({ mode: "off", reason: expect.stringContaining("does not run here") });
  });
});

const onWindows = process.platform === "win32";
const SERVER = 'const s = Bun.serve({ port: 0, fetch: () => new Response("ok") }); console.log("listening on " + s.port);';

/**
 * A server behind a script started the way npm's is: `env` execs bash, and
 * Git Bash drops the process in between, so the parent chain breaks there.
 */
function serverScript(dir: TempDir): void {
  dir.write({
    "server.js": SERVER,
    "serve.sh": `#!/usr/bin/env bash\n"${process.execPath.replace(/\\/g, "/")}" server.js\n`,
  });
}

async function portIn(read: () => string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const port = /listening on (\d+)/.exec(read())?.[1];
    if (port !== undefined) return Number(port);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the server never said where it listens: ${read()}`);
}

const answers = (port: number): Promise<boolean> =>
  fetch(`http://127.0.0.1:${String(port)}/`).then(
    (response) => response.ok,
    () => false,
  );

/** Windows takes a moment to tear a job down after the handle closes. */
async function goesQuiet(port: number): Promise<boolean> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (!(await answers(port))) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe.skipIf(!onWindows)("a stop on Windows", () => {
  test("is compiled once into bin/ under the cache directory, and older versions go", async () => {
    tmp = makeTempDir("wraith-job-");
    tmp.write({ "bin/job-run-000000000000.exe": "an older version" });

    const status = await jobRunner(tmp.path);
    expect(status.mode).toBe("on");
    expect(status.mode === "on" && status.path.startsWith(join(tmp.path, "bin"))).toBe(true);
    expect(existsSync(tmp.file("bin/job-run-000000000000.exe"))).toBe(false);
    expect(await jobRunner(tmp.path)).toBe(status);
  });

  test("takes down a server a script started, not only the shell", async () => {
    const bash = await findBash();
    if (bash === null) throw new Error("this test needs Git Bash");
    tmp = makeTempDir("wraith-job-");
    serverScript(tmp);

    const controller = new AbortController();
    let output = "";
    const running = runProcess({
      command: bash,
      args: ["-c", "./serve.sh"],
      cwd: tmp.path,
      signal: controller.signal,
      maxOutputBytes: 64 * 1024,
      onOutput: (chunk) => {
        output += chunk.toString();
      },
      contain: { dir: tmp.file("cache") },
    }).catch(() => undefined);

    const port = await portIn(() => output);
    expect(await answers(port)).toBe(true);
    controller.abort();
    await running;
    expect(await goesQuiet(port)).toBe(true);
  });

  test("takes it down too when the host dies without stopping anything", async () => {
    const bash = await findBash();
    if (bash === null) throw new Error("this test needs Git Bash");
    tmp = makeTempDir("wraith-job-");
    serverScript(tmp);
    const bin = join(import.meta.dir, "../../src/tools/bin.ts").replace(/\\/g, "/");
    tmp.write({
      "host.ts": [
        `import { runProcess } from "${bin}";`,
        "await runProcess({",
        `  command: ${JSON.stringify(bash)}, args: ["-c", "./serve.sh"], cwd: ${JSON.stringify(tmp.path)},`,
        "  maxOutputBytes: 65536, onOutput: (chunk) => process.stdout.write(chunk),",
        `  contain: { dir: ${JSON.stringify(tmp.file("cache"))} },`,
        "});",
      ].join("\n"),
    });

    const host = spawn(process.execPath, [tmp.file("host.ts")], { cwd: tmp.path, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    host.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    host.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const port = await portIn(() => output);
    expect(await answers(port)).toBe(true);

    const gone = new Promise((resolve) => host.on("exit", resolve));
    host.kill(); // TerminateProcess: no handler of the host's runs
    await gone;
    expect(await goesQuiet(port)).toBe(true);
  });
});
