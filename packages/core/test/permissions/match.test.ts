import { describe, expect, test } from "bun:test";
import { describeRule, matchPattern, ruleMatches } from "../../src/permissions/match";
import type { PermissionRule } from "../../src/permissions/types";

/** L1 — rule matching decides what an agent may touch. */

describe("matchPattern", () => {
  test("a leading ! negates the pattern", () => {
    expect(matchPattern("!.git/**", "src/a.ts")).toBe(true);
    expect(matchPattern("!.git/**", ".git/config")).toBe(false);
  });
});

describe("ruleMatches", () => {
  const target = (over: Partial<Parameters<typeof ruleMatches>[1]> = {}) => ({
    toolName: "write_file",
    paths: ["src/a.ts"],
    ...over,
  });

  test("a rule with no criteria is a catch-all", () => {
    expect(ruleMatches({ decision: "deny" }, target())).toBe(true);
  });

  test("tool names are matched as globs", () => {
    expect(ruleMatches({ tool: "write_*", decision: "deny" }, target())).toBe(true);
    expect(ruleMatches({ tool: "read_*", decision: "deny" }, target())).toBe(false);
  });

  test("every criterion in a rule has to match", () => {
    const rule: PermissionRule = { tool: "write_file", path: "docs/**", decision: "allow" };
    expect(ruleMatches(rule, target())).toBe(false);
  });

  test("a path rule does not apply to a call that claims no path", () => {
    const rule: PermissionRule = { path: "src/**", decision: "allow" };
    expect(ruleMatches(rule, target({ paths: [] }))).toBe(false);
  });

  test("a command rule only applies to calls carrying a command", () => {
    const rule: PermissionRule = { command: "git *", decision: "allow" };
    expect(ruleMatches(rule, target({ paths: [], command: "git status" }))).toBe(true);
    expect(ruleMatches(rule, target({ paths: [], command: "rm -rf /" }))).toBe(false);
    expect(ruleMatches(rule, target())).toBe(false);
  });

  describe("a call touching several paths", () => {
    const both = target({ paths: ["src/a.ts", ".git/config"] });

    test("is only allowed by a rule that covers all of them", () => {
      expect(ruleMatches({ path: "src/**", decision: "allow" }, both)).toBe(false);
      expect(ruleMatches({ path: "**", decision: "allow" }, both)).toBe(true);
    });

    test("is denied by a rule that covers any one of them", () => {
      expect(ruleMatches({ path: ".git/**", decision: "deny" }, both)).toBe(true);
    });
  });
});

describe("describeRule", () => {
  test("names the criteria so a refusal can be explained", () => {
    expect(describeRule({ tool: "bash", command: "rm *", decision: "deny" })).toBe(
      "rule tool bash + command rm *",
    );
    expect(describeRule({ decision: "deny" })).toBe("the catch-all rule");
  });
});
