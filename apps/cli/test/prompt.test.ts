import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAppPaths, TOOL_POLICY_GUIDANCE } from "@wraith-ai/core";
import { environmentBlock, loadSystemPrompt } from "../src/prompt";

/**
 * L1 — what the model is told before it does anything.
 *
 * Every line of the environment block replaces at least one round trip. The
 * session that motivated it had the agent run `find … | wc -l`, then cmd
 * syntax, then PowerShell, purely because nothing said which platform it was on.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function workspace(): string {
  dir = mkdtempSync(join(tmpdir(), "wraith-prompt-"));
  return dir;
}

const pathsFor = (root: string) =>
  resolveAppPaths({ cwd: root, home: root, platform: process.platform, env: {} });

describe("the environment block", () => {
  test("states the things the agent would otherwise go looking for", async () => {
    const root = workspace();
    mkdirSync(join(root, "packages"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}", "utf8");

    const block = await environmentBlock(pathsFor(root), root);

    expect(block).toContain(root);
    expect(block).toContain(process.platform);
    expect(block).toContain("bash");
    expect(block).toContain("packages/");
    expect(block).toContain("package.json");
  });

  test("names the branch when there is a repository, and says no when there is not", async () => {
    const root = workspace();
    expect(await environmentBlock(pathsFor(root), root)).toContain("Git repository: no");

    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feature/x\n", "utf8");

    expect(await environmentBlock(pathsFor(root), root)).toContain("branch feature/x");
  });

  test("a detached head is reported as such rather than as no repository", async () => {
    const root = workspace();
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "9c1f2b3d4e5f\n", "utf8");

    expect(await environmentBlock(pathsFor(root), root)).toContain("(detached)");
  });

  test("hides the directories that would crowd out everything else", async () => {
    const root = workspace();
    mkdirSync(join(root, "node_modules"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });

    const block = await environmentBlock(pathsFor(root), root);
    expect(block).toContain("src/");
    expect(block).not.toContain("node_modules");
  });
});

describe("the assembled prompt", () => {
  test("always carries the fragment the permission model depends on", async () => {
    const root = workspace();
    const prompt = await loadSystemPrompt(pathsFor(root), root);

    expect(prompt).toContain(TOOL_POLICY_GUIDANCE.slice(0, 40));
    expect(prompt).toContain("## Environment");
  });

  /**
   * An override changes the personality, not the contract: the tool guidance
   * and the environment are appended either way, or replacing the prompt would
   * quietly remove the rule that stops a denied call being retried (§8.2.1).
   */
  test("a project override replaces the product half and keeps the rest", async () => {
    const root = workspace();
    mkdirSync(join(root, ".wraith"), { recursive: true });
    writeFileSync(join(root, ".wraith", "prompt.md"), "You are a haiku bot.", "utf8");

    const prompt = await loadSystemPrompt(pathsFor(root), root);

    expect(prompt).toContain("You are a haiku bot.");
    expect(prompt).not.toContain("You are Wraith");
    expect(prompt).toContain(TOOL_POLICY_GUIDANCE.slice(0, 40));
    expect(prompt).toContain("## Environment");
  });
});
