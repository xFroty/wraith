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

  /** §7.4: for a call that leaves the machine the grant is for the host, not the page. */
  describe("a network call", () => {
    const fetching = (url: string) =>
      request({ toolName: "web_fetch", danger: "network", claim: { url } });

    test("a fetch is granted for its host, so the next page does not ask again", () => {
      const grant = standingGrant(fetching("https://docs.rs/tokio/latest/tokio/"));

      expect(grant?.rule).toEqual({ tool: "web_fetch", domain: "docs.rs", decision: "allow" });
      expect(grant?.label).toBe("always allow fetching from `docs.rs`");
      expect(grant?.description).toBe("web_fetch from docs.rs no longer asks");
    });

    /** The row has to name where the call really goes, or it grants what nobody read. */
    test("the host is the one the address goes to, not the one it shows", () => {
      expect(standingGrant(fetching("https://docs.rs@evil.com/"))?.rule?.domain).toBe("evil.com");
      expect(standingGrant(fetching("https://DOCS.rs./x"))?.rule?.domain).toBe("docs.rs");
    });

    test("no offer for an address no host can be read out of", () => {
      expect(standingGrant(fetching("docs.rs/tokio"))).toBeUndefined();
    });

    test("a search names no host, so the grant is for the tool", () => {
      const grant = standingGrant(request({ toolName: "web_search", danger: "network", claim: {} }));

      expect(grant?.rule).toEqual({ tool: "web_search", decision: "allow" });
      expect(grant?.label).toBe("always allow `web_search`");
    });

    test("a tool that is not a network one and claims nothing still gets no offer", () => {
      expect(standingGrant(request({ toolName: "mcp__x__run", danger: "exec", claim: {} }))).toBeUndefined();
    });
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

  test("is there for a fetch, naming the host", () => {
    const rows = approvalRows({
      ...options,
      approval: {
        request: request({
          toolName: "web_fetch",
          danger: "network",
          claim: { url: "https://docs.rs/tokio" },
        }),
      },
    });

    expect(rows.map((row) => row.value)).toEqual(["once", "turn", "always", "refuse"]);
    expect(rows.find((row) => row.value === "always")?.label).toContain("docs.rs");
  });

  test("never sits under the cursor, which opens on the least committing row", () => {
    const rows = approvalRows({
      ...options,
      approval: { request: request({ claim: { command: "ls" } }) },
    });

    expect(rows[0]?.value).toBe("once");
  });
});
