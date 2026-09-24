import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEV_VERSION } from "@wraith-ai/core";
import { writeTrust } from "../src/trust";
import { startFakeProvider, type FakeProvider } from "./fake-provider";

/**
 * L5 — the compiled binary, which is the artifact people actually get.
 *
 * Everything else in this suite runs the CLI through `bun run`, and that is the
 * one thing a released binary never does. Four differences only show up here:
 * the version comes from `--define`, the system prompt comes from an embedded
 * asset instead of a path next to the source, ripgrep comes out of the binary
 * rather than off PATH, and there is no Bun on the machine at all.
 *
 * Skipped when `bin/` is empty, because building takes a minute and `bun test`
 * has to stay fast. CI builds first and then runs this **in a job without
 * `setup-bun`** — otherwise "works without Bun" is declared rather than tested
 * (§11).
 */

function binaryPath(): string | undefined {
  const fromEnv = process.env.WRAITH_BINARY;
  if (fromEnv !== undefined && fromEnv !== "" && existsSync(fromEnv)) return fromEnv;

  const guess = resolve(
    import.meta.dir,
    "..",
    "..",
    "..",
    "bin",
    process.platform === "win32" ? "wraith.exe" : "wraith",
  );
  return existsSync(guess) ? guess : undefined;
}

const binary = binaryPath();

interface Harness {
  workspace: string;
  home: string;
  provider: FakeProvider;
  run(args: string[]): Promise<{ stdout: string; stderr: string; code: number }>;
  cleanup(): Promise<void>;
}

async function harness(): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), "wraith-bin-"));
  const home = mkdtempSync(join(tmpdir(), "wraith-bin-home-"));
  const provider = await startFakeProvider([{ text: "hello from the binary" }]);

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
  // The fixture's config is the user's own; an untrusted one is not loaded (§5.10.3).
  writeTrust(home, workspace, "trusted");

  return {
    workspace,
    home,
    provider,
    async run(args) {
      const proc = Bun.spawn([binary as string, ...args], {
        cwd: workspace,
        env: { ...process.env, WRAITH_HOME: home, LOCAL_API_KEY: "not-checked", NO_COLOR: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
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
afterEach(async () => {
  await active?.cleanup();
  active = undefined;
});

describe.if(binary !== undefined)("the compiled binary", () => {
  /**
   * The only assertion that distinguishes a working `--define` from a knob that
   * does nothing. Every other version string is indistinguishable from outside,
   * which is precisely how `compaction.model` stayed inert for two milestones.
   */
  test("does not report the dev version", async () => {
    active = await harness();
    const { stdout, code } = await active.run(["--version"]);

    expect(code).toBe(0);
    expect(stdout.trim()).not.toBe(DEV_VERSION);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("knows it is a binary and reports what it carries", async () => {
    active = await harness();
    const { stdout } = await active.run(["doctor"]);

    expect(stdout).toContain("binary");
    // Not asserted as "bundled": a build made with --no-ripgrep is legitimate,
    // and this test must fail for a broken build, not for a deliberate one.
    expect(stdout).toContain("ripgrep");
  });

  /**
   * The failure this whole step exists for. Before the asset import the binary
   * resolved the prompt against a directory that does not exist inside it, the
   * read swallowed the error, and the agent ran with no product prompt at all —
   * a worse agent, no message, nothing to point at. Asserting on the request
   * body is the only place that difference is visible.
   */
  test("sends the product system prompt, which only an asset import survives", async () => {
    active = await harness();
    const { code } = await active.run(["run", "say hello"]);
    expect(code).toBe(0);

    const first = active.provider.requests[0] as
      | { messages?: { role: string; content: string }[] }
      | undefined;
    const system = first?.messages?.find((message) => message.role === "system")?.content ?? "";

    expect(system).toContain("You are Wraith");
    expect(system).toContain("## Environment");
  });

  /**
   * The guard that stands between a pipe and Ink's own "Raw mode is not
   * supported", which is what a user would otherwise see (§M7).
   */
  test("refuses to chat into a pipe, in words rather than a stack trace", async () => {
    active = await harness();
    const { stderr, code } = await active.run(["chat"]);

    expect(code).toBe(2);
    expect(stderr).toContain("nobody to chat with");
    expect(stderr).not.toContain("Raw mode");
  });

  /**
   * `wraith chat` imports the front end dynamically so a non-interactive run
   * does not pay for React, and the bundler has to pull it in statically anyway
   * (§13, risk 6). Nothing this suite can run proves that — the guard above
   * refuses before the import — so the check is on the artifact: if the bundler
   * ever stops following that import, these markers leave with it and `chat`
   * fails on a user's machine and nowhere else.
   */
  test("carries the front end it loads dynamically", () => {
    const bytes = readFileSync(binary as string);
    for (const marker of ["Raw mode is not supported on the stdin provided to Ink", "/help for commands"]) {
      expect(bytes.includes(Buffer.from(marker, "utf8"))).toBe(true);
    }
  });
});
