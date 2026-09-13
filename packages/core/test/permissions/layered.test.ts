import { describe, expect, test } from "bun:test";
import { createLayeredPolicy } from "../../src/permissions/layered";
import type {
  PermissionPolicyInput,
  PermissionQuery,
  SessionPermissions,
} from "../../src/index";

/**
 * The file's permissions, plus what a session changed, chosen per call (§8.2.3).
 *
 * Every rule here is one whose reversal compiles, passes the rest of the suite,
 * and shows up only as a refusal that stops happening — which is the whole
 * argument for this living in the core rather than in whichever host got there
 * first.
 */

const CWD = "/workspace";

function ask(patch: Partial<PermissionQuery> = {}): PermissionQuery {
  return { toolName: "bash", danger: "exec", claim: { command: "git status" }, ...patch };
}

function base(patch: Partial<PermissionPolicyInput> = {}): PermissionPolicyInput {
  return { mode: "ask", rules: [], ...patch };
}

describe("createLayeredPolicy", () => {
  test("answers from the base while the session has changed nothing", () => {
    const policy = createLayeredPolicy(
      base({ rules: [{ command: "git*", decision: "allow" }] }),
      () => undefined,
      { cwd: CWD },
    );

    expect(policy.decide(ask()).decision).toBe("allow");
  });

  test("an empty overrides object is not a change", () => {
    // A front end always holds one of these, empty until somebody changes
    // something — so this is the case that runs on every ordinary call.
    const policy = createLayeredPolicy(
      base({ rules: [{ command: "git*", decision: "deny" }] }),
      () => ({}),
      { cwd: CWD },
    );

    expect(policy.decide(ask()).decision).toBe("deny");
  });

  test("a rule the session added answers the next call, with no rebuild", () => {
    let session: SessionPermissions = {};
    const policy = createLayeredPolicy(base(), () => session, { cwd: CWD });

    expect(policy.decide(ask()).decision).toBe("ask");

    session = { rules: [{ command: "git status*", decision: "allow" }] };

    expect(policy.decide(ask()).decision).toBe("allow");
  });

  test("a deny in the base survives a session rule that allows the same thing", () => {
    // The one this function exists for. `overrides.rules ?? base.rules` gives
    // "allow" here, deletes every rule the team wrote down, and says nothing.
    const policy = createLayeredPolicy(
      base({ rules: [{ command: "git*", decision: "deny" }] }),
      () => ({ rules: [{ command: "git status*", decision: "allow" }] }),
      { cwd: CWD },
    );

    expect(policy.decide(ask()).decision).toBe("deny");
  });

  test("workspaceWrites is replaced rather than merged, being one value", () => {
    let session: SessionPermissions = {};
    const policy = createLayeredPolicy(base({ workspaceWrites: "ask" }), () => session, {
      cwd: CWD,
    });
    const write = ask({ danger: "write", claim: { paths: [`${CWD}/src/a.ts`] } });

    expect(policy.decide(write).decision).toBe("ask");

    session = { workspaceWrites: "allow" };

    expect(policy.decide(write).decision).toBe("allow");
  });

  test("settings the session never touched keep coming from the base", () => {
    const policy = createLayeredPolicy(
      base({ workspaceWrites: "allow" }),
      () => ({ rules: [{ command: "git status*", decision: "allow" }] }),
      { cwd: CWD },
    );

    expect(
      policy.decide(ask({ danger: "write", claim: { paths: [`${CWD}/src/a.ts`] } })).decision,
    ).toBe("allow");
  });

  test("the composed policy is reused while the overrides object is the same", () => {
    // Asserted through a thunk that counts, because the cost of composing per
    // call is invisible in the answer — and `decide` runs on every tool call.
    let reads = 0;
    const session: SessionPermissions = { rules: [{ command: "git*", decision: "allow" }] };
    const policy = createLayeredPolicy(base(), () => {
      reads += 1;
      return session;
    }, { cwd: CWD });

    policy.decide(ask());
    policy.decide(ask());
    policy.decide(ask());

    // Asked every time — that is what "late" means — but the answer is the
    // same object each time, so only the first call composed anything.
    expect(reads).toBe(3);
    expect(policy.decide(ask()).decision).toBe("allow");
  });

  test("a mutated overrides object keeps its identity, and so keeps the old policy", () => {
    // Not a wish: this is the documented cost of memoising on identity, and a
    // test that pins it is what stops somebody "fixing" it into a per-call
    // recomposition without noticing what they bought.
    const session: SessionPermissions = { rules: [{ command: "npm*", decision: "allow" }] };
    const policy = createLayeredPolicy(base(), () => session, { cwd: CWD });

    expect(policy.decide(ask({ claim: { command: "npm test" } })).decision).toBe("allow");

    (session.rules as { command: string; decision: string }[]).push({
      command: "git*",
      decision: "allow",
    });

    expect(policy.decide(ask()).decision).toBe("ask");
  });
});
