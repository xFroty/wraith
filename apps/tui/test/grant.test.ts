import { describe, expect, test } from "bun:test";
import type { ApprovalRequest } from "@wraith-ai/core";
import { approvalRows } from "../src/approval";
import { standingGrant } from "../src/grant";

/**
 * What "stop asking me about this" is allowed to mean (§8.2.3).
 *
 * Half of these assert an *absent* offer, and that is the half worth having:
 * a row that promises to stop the asking and does not is the failure mode this
 * whole shape exists to avoid — the one Claude Code collects reports about when
 * a saved rule still prompts (#6850).
 */

function request(patch: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    approvalId: "a1",
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    danger: "exec",
    claim: {},
    summary: "runs a command",
    ...patch,
  };
}

describe("standing grants", () => {
  test("keeps the subcommand, so allowing `git status` does not allow `git push`", () => {
    const grant = standingGrant(
      request({ claim: { command: "git status --short" } }),
    );

    expect(grant?.rule).toEqual({ tool: "bash", command: "git status*", decision: "allow" });
    expect(grant?.label).toContain("git status*");
  });

  test("a bare program keeps its own name", () => {
    expect(standingGrant(request({ claim: { command: "ls" } }))?.rule?.command).toBe("ls*");
  });

  test("a flag is not a subcommand", () => {
    expect(standingGrant(request({ claim: { command: "ls -la" } }))?.rule?.command).toBe("ls*");
  });

  test("stderr folded into stdout still gets an offer", () => {
    const grant = standingGrant(request({ claim: { command: "bun test 2>&1" } }));
    expect(grant?.rule?.command).toBe("bun test*");
  });

  test("no offer for a compound line — the policy judges each half separately", () => {
    expect(standingGrant(request({ claim: { command: "npm test && rm -rf dist" } }))).toBeUndefined();
  });

  test("no offer when the text does not settle it, because the rule would not either", () => {
    // The policy caps a rule-derived allow at `ask` for anything with concerns,
    // so this row would be a promise broken by the very next call.
    expect(standingGrant(request({ claim: { command: "sudo apt install curl" } }))).toBeUndefined();
  });

  test("no offer when the program name is not a plain token", () => {
    expect(standingGrant(request({ claim: { command: "./*.sh" } }))).toBeUndefined();
  });

  test("writes inside the workspace offer the setting, not a rule", () => {
    const grant = standingGrant(
      request({ toolName: "write_file", danger: "write", claim: { paths: ["src/a.ts"] } }),
    );

    expect(grant?.rule).toBeUndefined();
    expect(grant?.setting).toEqual({ path: "permissions.workspaceWrites", value: "allow" });
  });

  test("no offer for a write that declares no path — where it lands is the question", () => {
    expect(
      standingGrant(request({ toolName: "write_file", danger: "write", claim: {} })),
    ).toBeUndefined();
  });
});

describe("the card row", () => {
  const options = { permission: "ask", modes: ["ask"] } as const;

  test("appears between the turn-shaped answer and the refusal", () => {
    const rows = approvalRows({
      ...options,
      approval: { request: request({ claim: { command: "ls" } }) },
    });

    expect(rows.map((row) => row.value)).toEqual(["once", "turn", "always", "refuse"]);
  });

  test("is absent when no honest standing answer exists", () => {
    const rows = approvalRows({
      ...options,
      approval: { request: request({ claim: { command: "a && b" } }) },
    });

    expect(rows.map((row) => row.value)).toEqual(["once", "turn", "refuse"]);
  });

  test("never sits under the cursor, which opens on the least committing row", () => {
    const rows = approvalRows({
      ...options,
      approval: { request: request({ claim: { command: "ls" } }) },
    });

    expect(rows[0]?.value).toBe("once");
  });
});
