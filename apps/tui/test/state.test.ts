import { describe, expect, test } from "bun:test";
import { defaultCompactionPolicy } from "@wraith-ai/core";
import { contextMeter, contextPercent } from "../src/meter";
import {
  createTuiStore,
  nextApprovalMode,
  type ApprovalMode,
  type TuiState,
} from "../src/state";
import { COMMANDS, helpLines, parseCommand } from "../src/commands";
import { plainTheme } from "@wraith-ai/ui-kit";

function baseState(patch: Partial<TuiState> = {}): TuiState {
  return {
    transcript: [],
    pending: [],
    glyphs: "unicode",
    cwd: "~/project",
    queue: [],
    status: "idle",
    permission: "ask",
    modes: ["ask", "auto"],
    permissions: {},
    approvalChoice: 0,
    model: { ref: "default", id: "m", provider: "p" },
    draft: "",
    cursor: 0,
    attachments: [],
    history: [],
    scroll: 0,
    frame: "classic",
    ...patch,
  };
}

describe("the store", () => {
  test("hands out a stable snapshot until something changes", () => {
    const store = createTuiStore(baseState());
    const first = store.get();
    expect(store.get()).toBe(first);

    store.update({ status: "running" });
    expect(store.get()).not.toBe(first);
    expect(store.get().status).toBe("running");
  });

  test("notifies subscribers, and stops once they unsubscribe", () => {
    const store = createTuiStore(baseState());
    let notified = 0;
    const stop = store.subscribe(() => (notified += 1));

    store.update({ status: "running" });
    store.append(["a line"], "system");
    expect(notified).toBe(2);

    stop();
    store.update({ status: "idle" });
    expect(notified).toBe(2);
  });

  test("appending nothing is not a change", () => {
    const store = createTuiStore(baseState());
    const before = store.get();
    store.append([], "system");
    expect(store.get()).toBe(before);
  });

  /**
   * A notification costs a React pass, a Yoga layout and a repainted screen,
   * and the keys people hold down are exactly the ones that stop changing
   * anything: backspace on an empty composer, the wheel at the bottom of the
   * transcript, an arrow at the end of the line. Each of those used to buy a
   * frame to redraw what was already on it.
   */
  test("a patch that changes nothing is not a change", () => {
    const store = createTuiStore(baseState({ draft: "hi", cursor: 2, scroll: 0 }));
    let notified = 0;
    store.subscribe(() => (notified += 1));
    const before = store.get();

    store.update({ draft: "hi", cursor: 2, historyIndex: undefined });
    store.update({ scroll: 0 });
    store.update((state) => ({ status: state.status }));

    expect(notified).toBe(0);
    expect(store.get()).toBe(before);

    // One changed field is enough to make the whole patch a change.
    store.update({ draft: "hi", cursor: 1 });
    expect(notified).toBe(1);
    expect(store.get().cursor).toBe(1);
  });

  /**
   * Identity, not contents: everything the store holds is a primitive or an
   * array its writer replaces wholesale, and a deep compare over the transcript
   * would cost more than the frame it saves.
   */
  test("an equal-looking array is still a change", () => {
    const one = { text: "one", attachments: [] };
    const store = createTuiStore(baseState({ queue: [one] }));
    let notified = 0;
    store.subscribe(() => (notified += 1));

    store.update({ queue: [one] });
    expect(notified).toBe(1);
  });

  test("an updater sees the current state", () => {
    const one = { text: "one", attachments: [] };
    const two = { text: "two", attachments: [] };
    const store = createTuiStore(baseState({ queue: [one] }));
    store.update((state) => ({ queue: [...state.queue, two] }));
    expect(store.get().queue).toEqual([one, two]);
  });

  /**
   * `Shift+Tab` is the only route to the classifier for somebody who does not
   * read flags, so it has to reach `auto` and come back.
   */
  test("the permission key walks the reachable modes and wraps", () => {
    const pair: readonly ApprovalMode[] = ["ask", "auto"];
    expect(nextApprovalMode("ask", pair)).toBe("auto");
    expect(nextApprovalMode("auto", pair)).toBe("ask");
  });

  /**
   * The rule the whole of step 4 rests on: `yolo` is reachable only where a
   * flag or the config file put it in the set. A cycle that walked the constant
   * would let a keystroke arrive at "approve everything" — and on the way back
   * to `ask`, since the mode is now read live, it would do so in passing.
   */
  test("no keystroke reaches yolo unless the session was launched into it", () => {
    expect(nextApprovalMode("ask", ["ask", "auto"])).not.toBe("yolo");
    expect(nextApprovalMode("auto", ["ask", "auto"])).not.toBe("yolo");

    const unlocked: readonly ApprovalMode[] = ["ask", "auto", "yolo"];
    expect(nextApprovalMode("auto", unlocked)).toBe("yolo");
    expect(nextApprovalMode("yolo", unlocked)).toBe("ask");
  });

  /** One reachable mode is `--yolo` or `permissions.mode`: nothing to cycle. */
  test("a session with one reachable mode stays where it is", () => {
    expect(nextApprovalMode("yolo", ["yolo"])).toBe("yolo");
  });
});

describe("the context meter", () => {
  test("is absent when nothing knows the window size", () => {
    expect(contextMeter(baseState())).toBeUndefined();
    expect(contextMeter(baseState({ contextLimit: 1000 }))).toBeUndefined();
  });

  /**
   * The percentage is of the compaction threshold, not of the window: a bar
   * reading 60% at the moment half the history is taken away is worse than no
   * bar at all.
   */
  test("measures against the compaction threshold, not the window", () => {
    const policy = { ...defaultCompactionPolicy, bufferTokens: 1_000, reserveOutputTokens: 1_000 };
    const meter = contextMeter(
      baseState({ contextLimit: 10_000, contextPolicy: policy, lastInputTokens: 4_000 }),
    );

    expect(meter?.threshold).toBe(8_000);
    expect(contextPercent(meter!)).toBe(50);
  });

  test("reads empty before the first request rather than hiding", () => {
    const meter = contextMeter(
      baseState({ contextLimit: 10_000, contextPolicy: defaultCompactionPolicy }),
    );
    expect(meter?.used).toBe(0);
  });
});

describe("slash commands", () => {
  test("a line is a command only when it opens with a slash", () => {
    expect(parseCommand("what does /model do?")).toBeNull();
    expect(parseCommand("/help")).toEqual({ name: "help", rest: "" });
  });

  test("the rest of the line is the argument", () => {
    expect(parseCommand("  /model  openrouter:some/model  ")).toEqual({
      name: "model",
      rest: "openrouter:some/model",
    });
  });

  test("the help listing covers every command in the table", () => {
    const lines = helpLines(plainTheme).join("\n");
    for (const command of COMMANDS) expect(lines).toContain(`/${command.name}`);
  });
});
