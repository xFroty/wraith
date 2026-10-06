import { describe, expect, test } from "bun:test";
import { describeRule, hostOf, matchPattern, ruleMatches } from "../../src/permissions/match";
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

/**
 * §7.4: a rule for a host. Compared with the host an address *names* — the text
 * of an address is the one thing an attacker gets to write.
 */
describe("a rule for a domain", () => {
  const fetching = (url: string | undefined) => ({
    toolName: "web_fetch",
    paths: [],
    ...(url === undefined ? {} : { url }),
  });
  const allow = (domain: string): PermissionRule => ({ domain, decision: "allow" });

  test("matches the host, whatever the path, port or scheme", () => {
    expect(ruleMatches(allow("docs.rs"), fetching("https://docs.rs/tokio/latest"))).toBe(true);
    expect(ruleMatches(allow("docs.rs"), fetching("http://docs.rs:8443/?q=1"))).toBe(true);
    expect(ruleMatches(allow("docs.rs"), fetching("https://crates.io/"))).toBe(false);
  });

  test("ignores case, and a trailing dot on either side", () => {
    expect(ruleMatches(allow("Docs.RS"), fetching("https://DOCS.rs/"))).toBe(true);
    expect(ruleMatches(allow("docs.rs."), fetching("https://docs.rs/"))).toBe(true);
    expect(ruleMatches(allow("docs.rs"), fetching("https://docs.rs./"))).toBe(true);
  });

  /** Each of these reads as docs.rs to a person and goes somewhere else. */
  test.each([
    "https://docs.rs@evil.com/",
    "https://evil.com/docs.rs",
    "https://evil.com/?next=https://docs.rs/",
    "https://docs.rs.evil.com/",
    "https://notdocs.rs/",
  ])("%s is not docs.rs", (url) => {
    expect(ruleMatches(allow("docs.rs"), fetching(url))).toBe(false);
  });

  test("*.name is every subdomain, at any depth, and not the name itself", () => {
    const rule = allow("*.example.com");
    expect(ruleMatches(rule, fetching("https://api.example.com/"))).toBe(true);
    expect(ruleMatches(rule, fetching("https://a.b.example.com/"))).toBe(true);
    expect(ruleMatches(rule, fetching("https://example.com/"))).toBe(false);
    expect(ruleMatches(rule, fetching("https://badexample.com/"))).toBe(false);
  });

  test("* is every host", () => {
    expect(ruleMatches(allow("*"), fetching("https://anything.test/"))).toBe(true);
  });

  /** Otherwise an allow for a host would let through a search, which names none. */
  test("only a call that claims an address can match", () => {
    expect(ruleMatches(allow("*"), fetching(undefined))).toBe(false);
    expect(ruleMatches({ domain: "*", decision: "deny" }, fetching(undefined))).toBe(false);
  });

  test("an address no host can be read out of matches nothing", () => {
    expect(ruleMatches(allow("*"), fetching("docs.rs/tokio"))).toBe(false);
    expect(ruleMatches(allow("*"), fetching("file:///etc/passwd"))).toBe(false);
  });

  test("the tool still has to match too", () => {
    const rule: PermissionRule = { tool: "web_fetch", domain: "docs.rs", decision: "allow" };
    expect(ruleMatches(rule, fetching("https://docs.rs/"))).toBe(true);
    expect(ruleMatches(rule, { ...fetching("https://docs.rs/"), toolName: "other_tool" })).toBe(false);
  });
});

describe("hostOf", () => {
  test("is the host as a rule compares it", () => {
    expect(hostOf("https://Docs.RS./tokio")).toBe("docs.rs");
    expect(hostOf("https://user:pw@evil.com:8443/x")).toBe("evil.com");
    // The parser has already turned these into the address they mean.
    expect(hostOf("http://2130706433/")).toBe("127.0.0.1");
  });

  test("is nothing for what is not a web address", () => {
    expect(hostOf("docs.rs")).toBeUndefined();
    expect(hostOf("file:///etc/passwd")).toBeUndefined();
  });
});

describe("describeRule", () => {
  test("names the criteria so a refusal can be explained", () => {
    expect(describeRule({ tool: "bash", command: "rm *", decision: "deny" })).toBe(
      "rule tool bash + command rm *",
    );
    expect(describeRule({ tool: "web_fetch", domain: "docs.rs", decision: "allow" })).toBe(
      "rule tool web_fetch + domain docs.rs",
    );
    expect(describeRule({ decision: "deny" })).toBe("the catch-all rule");
  });
});
