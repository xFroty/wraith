import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentError,
  createInbox,
  createMemorySessionStore,
  createTaskRegistry,
  hostMessage,
  instructionsMessage,
  onDemandNotice,
  type McpServerStatus,
  type SessionStore,
  type TaskRegistry,
  userMessage,
} from "@wraith-ai/core";
import type { ScriptedStep } from "@wraith-ai/testing";
import { plainTheme, stripAnsi } from "@wraith-ai/ui-kit";
import { createController, type Controller } from "../src/controller";
import type { TuiDeps } from "../src/deps";
import { fakeAgent, type FakeAgent } from "./fake-agent";
import { fakeDeps, titleAs, type FakeWorkspace } from "./fake-deps";

/**
 * L2 for the front end: the turn loop, which is where the five rules
 * either hold or fail silently.
 *
 * Assertions are on what the store and the state say afterwards, never on a
 * rendered frame — a frame proves the drawing, and everything worth breaking
 * here happens before anything is drawn.
 */

const OPTIONS = { theme: plainTheme, width: 80 };

async function until(
  predicate: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function idle(controller: Controller): Promise<void> {
  await until(() => controller.store.get().status === "idle", "the turn to finish");
}

function transcript(controller: Controller): string {
  return controller.store
    .get()
    .transcript.map((line) => line.text)
    .join("\n");
}

describe("a turn", () => {
  test("shows the prompt, the answer, and stores what the run produced", async () => {
    const workspace = await fakeDeps({ steps: [{ text: "hello there" }] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("say hello");
    await idle(controller);

    expect(transcript(controller)).toContain("say hello");
    expect(transcript(controller)).toContain("hello there");

    // The next turn continues from what the run returned, not
    // from a second reading of the log.
    const messages = controller.session.messages;
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]?.role).toBe("user");

    const records = await workspace.store.records(workspace.deps.session.id);
    expect(records?.some((record) => record.type === "message")).toBe(true);
    await controller.close();
  });

  /**
   * The session took only the messages from a turn, so its
   * meta never learned the model: every turn looked like a model change, wrote
   * the identity again and — with a prompt — sent a fresh one, losing the cache.
   */
  test("the session takes the whole turn, so the next one is not a model change", async () => {
    const workspace = await fakeDeps({ steps: [{ text: "one" }, { text: "two" }] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("first");
    await idle(controller);
    controller.submit("second");
    await until(() => transcript(controller).includes("two"), "the second answer");
    await idle(controller);

    const records = (await workspace.store.records(workspace.deps.session.id)) ?? [];
    const identities = records.filter((record) => record.type === "meta" && "model" in record.meta);
    expect(identities).toHaveLength(1);
    expect(controller.session.meta).toMatchObject({ model: "vendor/model" });
    await controller.close();
  });

  /** What was said stands apart from what was done, the way Claude Code spaces a turn. */
  test("the model's words and each call get a dot, with a blank row between the two kinds", async () => {
    const workspace = await fakeDeps({
      steps: [
        { text: "Checking.", toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "All done." },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("go");
    await until(() => controller.store.get().approval !== undefined, "the approval card");
    controller.answerApproval({ decision: "approved" });
    await idle(controller);

    const text = controller.store.get().transcript.map((line) => stripAnsi(line.text));
    const said = text.indexOf("● Checking.");
    const call = text.findIndex((line) => line.startsWith("● probe("));
    const answer = text.indexOf("● All done.");

    expect(said).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(said);
    expect(text[call - 1]).toBe("");
    expect(answer).toBeGreaterThan(call);
    expect(text[answer - 1]).toBe("");
    expect(text.filter((line) => line.startsWith("●"))).toHaveLength(3);
    // The mark is not what was done, so a selection starts after it.
    expect(controller.store.get().transcript[call]?.lead).toBe(2);
    await controller.close();
  });

  test("input during a turn steers it: not dropped, not blocking, and in before the next answer", async () => {
    const workspace = await fakeDeps({
      steps: [
        { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "first done" },
        { text: "a turn of its own" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("first");
    await until(() => controller.store.get().approval !== undefined, "the approval card");

    // The composer is still live while the turn waits on a person.
    controller.submit("second");
    expect(controller.store.get().queue).toEqual([{ text: "second", attachments: [] }]);

    controller.answerApproval({ decision: "approved" });
    await idle(controller);

    // It entered this turn, so it left the waiting list and needed no turn of its own.
    expect(controller.store.get().queue).toEqual([]);
    expect(transcript(controller)).toContain("first done");
    expect(transcript(controller)).not.toContain("a turn of its own");
    const messages = controller.session.messages;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "user", "assistant"]);
    expect(JSON.stringify(messages[3])).toContain("second");
    await controller.close();
  });

  test("Esc hands back what was typed and not taken, and starts nothing after", async () => {
    const workspace = await fakeDeps({
      steps: [
        { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "never asked for" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("first");
    await until(() => controller.store.get().approval !== undefined, "the approval card");
    controller.submit("skip the e2e tests");
    controller.edit({ draft: "and lint", cursor: 8 });

    expect(controller.cancel()).toBe(true);
    await idle(controller);

    expect(controller.store.get().draft).toBe("skip the e2e tests\n\nand lint");
    expect(controller.store.get().queue).toEqual([]);
    expect(JSON.stringify(controller.session.messages)).not.toContain("skip the e2e tests");
    expect(transcript(controller)).not.toContain("never asked for");
    await controller.close();
  });

  /**
   * The order a person reads when the model asks for several things at once.
   *
   * The loop announces every call of a step while the model is still streaming
   * and runs them one at a time afterwards, so drawing each event as it arrives
   * put every answer below every question. The transcript only ever grows, so
   * the fix cannot be to go back and move a line: what is not settled yet waits
   * in the live tail instead.
   */
  test("each result lands under its own call, and the rest wait in the tail", async () => {
    const workspace = await fakeDeps({
      steps: [
        {
          toolCalls: [
            { toolCallId: "c1", toolName: "probe", input: { n: 1 } },
            { toolCallId: "c2", toolName: "probe", input: { n: 2 } },
          ],
        },
        { text: "done" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("twice");
    // The card holds the turn while the first call is on air, which is exactly
    // the moment worth asserting: the second call is in the live tail and
    // nowhere in the transcript, and that is what keeps the transcript in order.
    await until(() => controller.store.get().approval !== undefined, "the approval card");
    expect(controller.store.get().pending.map((line) => line.text)).toEqual([
      '● probe({"n":2}) (queued)',
    ]);
    expect(transcript(controller)).not.toContain("(queued)");

    controller.approveRest();
    await idle(controller);

    // Back to back: the dots are what separates one call from the next.
    const lines = transcript(controller).split("\n");
    const first = lines.indexOf('● probe({"n":1})');
    expect(lines.slice(first, first + 4)).toEqual([
      '● probe({"n":1})',
      "  ⎿ ok",
      '● probe({"n":2})',
      "  ⎿ ok",
    ]);
    expect(controller.store.get().pending).toEqual([]);
    await controller.close();
  });

  /**
   * Line by line, the way Codex and Claude Code stream. The tail never
   * shows half a line, which is what a fragment like `**wor` or `| fl` would be,
   * and before anything of a block is there it shows that something is coming.
   */
  test("the live tail shows whole lines, never half of one", async () => {
    const workspace = await fakeDeps({
      steps: [{ text: ["The first ", "line.\nThe sec", "ond line.\n\nAnother ", "paragraph."] }],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    const rows = new Set<string>();
    const unsubscribe = controller.store.subscribe(() => {
      for (const line of controller.store.get().pending) {
        rows.add(stripAnsi(line.text).replace(/^(● | {2})/, ""));
      }
    });
    controller.submit("go");
    await idle(controller);
    unsubscribe();

    expect(rows.has("…")).toBe(true);
    expect(rows.has("The first line.")).toBe(true);
    for (const row of rows) {
      expect(["", "…", "The first line.", "The second line.", "Another paragraph."]).toContain(row);
    }
    expect(transcript(controller)).toContain("Another paragraph.");
    await controller.close();
  });

  test("a delta that lands mid-line changes nothing on screen", async () => {
    const workspace = await fakeDeps({
      steps: [{ text: ["One", " two", " three", " four", " five", ".\n"] }],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    const drawn: string[] = [];
    let last = controller.store.get().pending;
    const unsubscribe = controller.store.subscribe(() => {
      const pending = controller.store.get().pending;
      if (pending === last) return;
      last = pending;
      if (pending.length > 0) drawn.push(stripAnsi(pending.map((line) => line.text).join("\n")));
    });
    controller.submit("go");
    await idle(controller);
    unsubscribe();

    // Six deltas, two tails: the mark, then the finished line.
    expect(drawn).toEqual(["● …", "● One two three four five."]);
    await controller.close();
  });

  test("the activity line follows the turn, fades at every step, and goes when it ends", async () => {
    const workspace = await fakeDeps({
      steps: [
        { reasoning: "which file", toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "done" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);
    const seen: string[] = [];
    const clocks = new Set<number>();
    const unsubscribe = controller.store.subscribe(() => {
      const activity = controller.store.get().activity;
      if (activity === undefined) return;
      clocks.add(activity.since);
      const said = [activity.kind, ...activity.tools].join(" ");
      if (seen.at(-1) !== said) seen.push(said);
    });

    controller.submit("go");
    await until(() => controller.store.get().approval !== undefined, "the approval card");
    controller.approveRest();
    await idle(controller);
    unsubscribe();

    expect(seen).toEqual([
      "waiting",
      "working",
      "thinking",
      "working",
      "preparing probe",
      "running probe",
      "waiting",
      "working",
      "writing",
    ]);
    // One clock for the whole turn: a step does not start it again.
    expect(clocks.size).toBe(1);
    expect(controller.store.get().activity).toBeUndefined();
    await controller.close();
  });

  test("a cancelled turn ends without leaving a card waiting on nobody", async () => {
    const workspace = await fakeDeps({
      steps: [{ toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] }],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("go");
    await until(() => controller.store.get().approval !== undefined, "the approval card");

    expect(controller.cancel()).toBe(true);
    // Already on its way out: a second press must fall through to the way out
    // of the application, or a turn that never ends traps `Ctrl+C`.
    expect(controller.cancel()).toBe(false);
    await idle(controller);

    expect(controller.store.get().approval).toBeUndefined();
    expect(controller.cancel()).toBe(false);
    await controller.close();
  });
});

describe("approvals", () => {
  test("a yes lets the call through", async () => {
    const workspace = await fakeDeps({
      steps: [
        { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "done" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("run the probe");
    await until(() => controller.store.get().approval !== undefined, "the approval card");
    expect(controller.store.get().approval?.request.toolName).toBe("probe");

    controller.answerApproval({ decision: "approved" });
    await idle(controller);

    expect(workspace.executed).toEqual(["probe"]);
    await controller.close();
  });

  test("anything that is not a yes is a no, and the tool never runs", async () => {
    const workspace = await fakeDeps({
      steps: [
        { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "fine" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("run the probe");
    await until(() => controller.store.get().approval !== undefined, "the approval card");

    controller.answerApproval({ decision: "denied", reason: "no" });
    await idle(controller);

    expect(workspace.executed).toEqual([]);
    await controller.close();
  });

  /**
   * "Yes to the rest" is scoped to the turn on purpose: a blanket approval that
   * outlived the request it was given for is `--yolo` arrived at by accident.
   */
  test("approving the rest of a turn stops asking, and expires with the turn", async () => {
    const workspace = await fakeDeps({
      steps: [
        {
          toolCalls: [
            { toolCallId: "c1", toolName: "probe", input: {} },
            { toolCallId: "c2", toolName: "probe", input: {} },
          ],
        },
        { text: "done" },
        { toolCalls: [{ toolCallId: "c3", toolName: "probe", input: {} }] },
        { text: "done again" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("twice");
    await until(() => controller.store.get().approval !== undefined, "the approval card");
    controller.approveRest();
    await idle(controller);
    expect(workspace.executed).toEqual(["probe", "probe"]);

    controller.submit("again");
    await until(() => controller.store.get().approval !== undefined, "a fresh approval card");
    controller.answerApproval({ decision: "denied" });
    await idle(controller);
    await controller.close();
  });

  /**
   * An agent in the background asks from a run of its own, also while no turn
   * is running. One switch for "the rest of this turn" would have covered every
   * later call of every agent until the next turn began.
   */
  test("the rest of a turn is granted to the run that asked, and to no other", async () => {
    const inbox = createInbox();
    const workspace = await fakeDeps({
      runtime: () => ({
        inbox,
        tasks: createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-agents"), inbox }),
        subagents: {
          list: () => [
            {
              id: "agent-7",
              sessionId: "parent.agent-7",
              agent: "general",
              description: "fix the tests",
              model: "m",
              working: true,
            },
          ],
          subscribe: () => () => undefined,
        },
      }),
    });
    const controller = await createController(workspace.deps, OPTIONS);
    const human = workspace.builds.at(-1)?.human;
    if (human === undefined) throw new Error("the build was given no human handler");
    const asked = {
      approvalId: "a1",
      toolCallId: "c1",
      toolName: "bash",
      input: {},
      danger: "exec" as const,
      claim: {},
      summary: "bash would run",
    };
    // An agent's calls carry its session's id, which is not the id the model knows it by.
    const from = (runId: string, sessionId = "parent.agent-7") => ({ sessionId, runId, messages: [] });

    const first = human(asked, from("run-1"));
    await until(() => controller.store.get().approval !== undefined, "the agent's card");
    // The card says whose question it is: the person may be reading something else.
    expect(controller.store.get().approval?.agent).toBe("general · fix the tests");
    controller.approveRest();
    expect(await first).toMatchObject({ decision: "approved" });

    // The same run is not asked again.
    expect(await human(asked, from("run-1"))).toMatchObject({ decision: "approved" });
    expect(controller.store.get().approval).toBeUndefined();

    // Another run of the same agent is, and so is the session's own agent.
    const later = human(asked, from("run-2"));
    await until(() => controller.store.get().approval !== undefined, "a card for the next run");
    controller.answerApproval({ decision: "denied" });
    expect(await later).toMatchObject({ decision: "denied" });

    const mine = human(asked, from("run-1", workspace.builds.at(-1)?.session.id ?? "the session"));
    await until(() => controller.store.get().approval !== undefined, "a card for the session's agent");
    expect(controller.store.get().approval?.agent).toBeUndefined();
    controller.answerApproval({ decision: "denied" });
    await mine;
    await controller.close();
  });
});

describe("/model", () => {
  /**
   * The regression the whole of step 1 exists for: switching a model in the
   * middle of a session must keep the conversation and must go through a real
   * second build, because the cache routing key is bound to the session.
   */
  test("switches without losing the history, and closes the agent it replaced", async () => {
    const workspace = await fakeDeps({ steps: [{ text: "first" }, { text: "second" }] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("hello");
    await idle(controller);
    const before = controller.session.messages.length;

    controller.submit("/model other/model");
    await until(() => workspace.builds.length === 2, "the second build");

    expect(workspace.builds[1]?.model).toBe("other/model");
    expect(workspace.builds[1]?.session.id).toBe(workspace.deps.session.id);
    expect(workspace.closed).toEqual([0]);
    expect(controller.session.messages.length).toBe(before);
    expect(controller.store.get().model.id).toBe("other/model");
    await controller.close();
  });

  test("with no argument it lists what there is to choose from", async () => {
    const workspace = await fakeDeps({ modelProfiles: ["default", "cheap"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/model");
    await until(() => transcript(controller).includes("cheap"), "the profile listing");
    expect(workspace.builds.length).toBe(1);
    await controller.close();
  });

  test("a model the registry refuses leaves the working one in place", async () => {
    const workspace = await fakeDeps();
    let failNext = false;
    const original = workspace.deps.buildAgent.bind(workspace.deps);
    const deps = {
      ...workspace.deps,
      buildAgent: async (request: Parameters<typeof original>[0]) => {
        if (failNext) throw new Error("no such model");
        return original(request);
      },
    };

    const controller = await createController(deps, OPTIONS);
    failNext = true;
    controller.submit("/model nonsense");
    await until(() => transcript(controller).includes("no such model"), "the error");

    // Still usable: the old build was never closed, so there is an agent left.
    expect(workspace.closed).toEqual([]);
    controller.submit("still works");
    await idle(controller);
    expect(transcript(controller)).toContain("still works");
    await controller.close();
  });
});

describe("permissions and sessions", () => {
  /**
   * The regression that holds the whole of step 4: a mode change is *not* a
   * build. It used to be one, which is why it had to wait for the turn to end —
   * a second build closes the tool registry the running turn is using. If
   * somebody puts `rebuild()` back into `cycleApprovalMode`, everything else
   * still passes and only this fails.
   */
  test("Shift+Tab changes the mode without building anything", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);
    expect(workspace.builds.length).toBe(1);

    controller.cycleApprovalMode();
    expect(controller.store.get().permission).toBe("auto");

    controller.cycleApprovalMode();
    expect(controller.store.get().permission).toBe("ask");

    expect(workspace.builds.length).toBe(1);
    expect(workspace.closed).toEqual([]);
    await controller.close();
  });

  /** The build was handed a question, so it answers with today's mode. */
  test("the agent reads the mode when a call needs deciding, not when it was built", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);
    const asked = workspace.builds[0]?.mode;

    expect(asked?.()).toBe("ask");
    controller.cycleApprovalMode();
    expect(asked?.()).toBe("auto");
    await controller.close();
  });

  /**
   * The point of the live seam, end to end. The mode is flipped **while the
   * turn is running**, with a card already on screen, and the assertion is on
   * *who decided* the next call rather than on whether it ran — a test on the
   * effect alone passes for the wrong reason when the handler simply falls
   * silent.
   */
  test("a mode change mid-turn sends the next question to the classifier", async () => {
    const workspace = await fakeDeps({
      steps: [
        { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { toolCalls: [{ toolCallId: "c2", toolName: "probe", input: {} }] },
        { text: "done" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("twice, please");
    await until(() => controller.store.get().approval !== undefined, "the first card");

    controller.cycleApprovalMode();
    expect(controller.store.get().permission).toBe("auto");
    // The open card is not answered by the key: it was asked under the old
    // mode, and the new one governs the next question.
    expect(controller.store.get().approval).toBeDefined();

    controller.answerApproval({ decision: "approved" });
    await idle(controller);

    expect(workspace.approvals.map((entry) => entry.decidedBy)).toEqual(["user", "classifier"]);
    expect(workspace.executed).toEqual(["probe", "probe"]);
    expect(workspace.builds.length).toBe(1);
    await controller.close();
  });

  /** The card row, which is a mode change and an answer in one gesture. */
  test("the classifier row approves this call and hands over the next", async () => {
    const workspace = await fakeDeps({
      steps: [
        { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { toolCalls: [{ toolCallId: "c2", toolName: "probe", input: {} }] },
        { text: "done" },
      ],
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("go");
    await until(() => controller.store.get().approval !== undefined, "the card");

    controller.approveAndAuto();
    await idle(controller);

    expect(controller.store.get().permission).toBe("auto");
    expect(workspace.approvals.map((entry) => entry.decidedBy)).toEqual(["user", "classifier"]);
    await controller.close();
  });

  /** `--yolo` and `permissions.mode` are the only doors, so this one says so. */
  test("a session with one reachable mode says the key cannot move it", async () => {
    const workspace = await fakeDeps({ permission: "yolo", modes: ["yolo"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.cycleApprovalMode();

    expect(controller.store.get().permission).toBe("yolo");
    expect(transcript(controller)).toContain("fixed at yolo");
    await controller.close();
  });

  test("/new moves to a fresh session and builds against it", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);
    const first = workspace.deps.session.id;

    controller.submit("/new");
    await until(() => controller.session.id !== first, "the new session");

    const second = controller.session.id;
    expect(workspace.builds[1]?.session.id).toBe(second);
    // The transcript is scrollback in this frame; lines already printed cannot
    // be taken back, so it is marked rather than cleared.
    expect(transcript(controller)).toContain(second);
    await controller.close();
  });
});

describe("naming the session", () => {
  test("a model names it after the first turn, and the record says so", async () => {
    const workspace = await fakeDeps({
      steps: [{ text: "one" }, { text: "two" }],
      titleRecords: titleAs("Naming things"),
    });
    const controller = await createController(workspace.deps, OPTIONS);
    const id = workspace.deps.session.id;

    controller.submit("first question");
    await idle(controller);
    await untilTitled(workspace, id, "Naming things");

    const records = await workspace.store.records(id);
    const title = records?.find((record) => record.type === "title");
    // The source, not just the text: a test on the text alone passes for the
    // wrong reason when the model says nothing and the derived name survives.
    expect(title).toMatchObject({ type: "title", source: "model" });
    await controller.close();
  });

  // The name lands after its turn, by which time the chat may be elsewhere.
  test("a name that arrives after /new stays with the session it names", async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const workspace = await fakeDeps({
      steps: [{ text: "one" }],
      titleRecords: async () => {
        await held;
        return [{ type: "title", title: "The first session", source: "model" }];
      },
    });
    const controller = await createController(workspace.deps, OPTIONS);
    const first = workspace.deps.session.id;

    controller.submit("first question");
    await idle(controller);
    controller.submit("/new");
    await until(() => controller.session.id !== first, "the new session");

    release();
    await untilTitled(workspace, first, "The first session");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(controller.store.get().title).not.toBe("The first session");
    await controller.close();
  });

  test("a second turn does not pay for a second name", async () => {
    let asked = 0;
    const workspace = await fakeDeps({
      steps: [{ text: "one" }, { text: "two" }],
      titleRecords: async () => {
        asked += 1;
        return [{ type: "title", title: "Once", source: "model" }];
      },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("first");
    await idle(controller);
    controller.submit("second");
    await idle(controller);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(asked).toBe(1);
    await controller.close();
  });

  test("the running cost comes from the store, never from adding runs up", async () => {
    const workspace = await fakeDeps({
      steps: [{ text: "hello", inputTokens: 10, outputTokens: 2 }],
      titleRecords: titleAs("Costly"),
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("hello");
    await idle(controller);
    await until(
      () => controller.store.get().costMicros !== undefined,
      "the cost from the store",
    );

    const summary = (await workspace.store.list()).find(
      (entry) => entry.id === workspace.deps.session.id,
    );
    expect(controller.store.get().costMicros).toBe(summary?.costMicros);
    await controller.close();
  });
});

describe("the other commands", () => {
  test("/help lists them", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("/help");
    await until(() => transcript(controller).includes("/compact"), "the help");
    await controller.close();
  });

  test("/context says how full the window is", async () => {
    const workspace = await fakeDeps({ contextLimit: 100_000 });
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("/context");
    await until(() => transcript(controller).includes("context"), "the meter");
    await controller.close();
  });

  test("/context says so plainly when no window size is known", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("/context");
    await until(() => transcript(controller).includes("no context window"), "the excuse");
    await controller.close();
  });

  test("/compact says so plainly when there is no compactor to press", async () => {
    const workspace = await fakeDeps({ contextLimit: 100_000 });
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("/compact");
    await until(() => transcript(controller).includes("compaction is off"), "the answer");
    await controller.close();
  });

  test("/compact on a session with nothing older than the tail says it is too short", async () => {
    const workspace = await fakeDeps({
      compaction: {
        contextLimit: 1_000_000,
        policy: { keepLastTurns: 1, bufferTokens: 0, summaryMaxTokens: 100, reserveOutputTokens: 0 },
        summary: "unused",
      },
    });
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("/compact");
    await until(() => transcript(controller).includes("the session is too short"), "the refusal");
    await controller.close();
  });

  const threeTurns = () => [
    userMessage("one"),
    { role: "assistant" as const, content: "the first answer, at some length" },
    userMessage("two"),
    { role: "assistant" as const, content: "the second answer, also long enough to count" },
    userMessage("three"),
    { role: "assistant" as const, content: "the third answer" },
  ];

  /**
   * The point of the command: the window is a thousand times larger
   * than the history, so the loop would never compact this — and it is asked for.
   */
  test("/compact summarizes far below the threshold, because it was asked to", async () => {
    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({ meta: { source: "chat" }, messages: threeTurns() });
    const workspace = await fakeDeps({
      store,
      session: seeded,
      compaction: {
        contextLimit: 1_000_000,
        policy: { keepLastTurns: 1, bufferTokens: 0, summaryMaxTokens: 100, reserveOutputTokens: 0 },
        summary: "## Goal\nkeep going",
      },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/compact");
    await until(() => transcript(controller).includes("compacted 4 messages"), "the summary");

    expect(controller.session.messages).toHaveLength(3);
    const written = ((await store.records("seeded")) ?? []).filter(
      (record) => record.type === "compaction" || record.type === "usage",
    );
    expect(written.map((record) => record.type)).toEqual(["compaction", "usage"]);
    await controller.close();
  });

  test("/compact hands its note to the compactor, and a bare one hands none", async () => {
    const workspace = await fakeDeps({ contextLimit: 100_000 });
    const notes: (string | undefined)[] = [];
    const original = workspace.deps.buildAgent.bind(workspace.deps);
    const deps = {
      ...workspace.deps,
      buildAgent: async (request: Parameters<typeof original>[0]) => {
        const built = await original(request);
        return {
          ...built,
          agent: {
            ...built.agent,
            compactor: {
              maybeCompact: async () => null,
              compactNow: async (_input: unknown, note?: string) => {
                notes.push(note);
                return null;
              },
            },
          },
        };
      },
    };
    const controller = await createController(deps, OPTIONS);

    controller.submit("/compact keep the file list");
    await until(() => notes.length === 1, "the first call");
    controller.submit("/compact");
    await until(() => notes.length === 2, "the second call");

    // Blank is the compactor's to ignore; the host passes what was typed.
    expect(notes).toEqual(["keep the file list", ""]);
    await controller.close();
  });

  /** Refused for being cut off, the summary was still written and paid for. */
  test("/compact with a summary cut off keeps the history, says why, and bills the call", async () => {
    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({ meta: { source: "chat" }, messages: threeTurns() });
    const workspace = await fakeDeps({ store, session: seeded, contextLimit: 100_000 });
    const original = workspace.deps.buildAgent.bind(workspace.deps);
    const deps = {
      ...workspace.deps,
      buildAgent: async (request: Parameters<typeof original>[0]) => {
        const built = await original(request);
        const cutOff = async (): Promise<never> => {
          throw new AgentError("compaction/truncated", "The summary was cut off.", {
            details: { usage: { inputTokens: 30, outputTokens: 10 } },
          });
        };
        return { ...built, agent: { ...built.agent, compactor: { maybeCompact: async () => null, compactNow: cutOff } } };
      },
    };
    const controller = await createController(deps, OPTIONS);

    controller.submit("/compact");
    await until(() => transcript(controller).includes("The summary was cut off."), "the refusal");
    await until(async () => ((await store.records("seeded")) ?? []).some((record) => record.type === "usage"), "the bill");

    expect(controller.session.messages).toHaveLength(6);
    const written = ((await store.records("seeded")) ?? []).filter(
      (record) => record.type === "compaction" || record.type === "usage",
    );
    expect(written).toMatchObject([{ type: "usage", usage: { inputTokens: 30, outputTokens: 10 } }]);
    await controller.close();
  });

  test("/compact on a compactor that cannot be asked says so instead of throwing", async () => {
    const workspace = await fakeDeps({ contextLimit: 100_000 });
    const original = workspace.deps.buildAgent.bind(workspace.deps);
    const deps = {
      ...workspace.deps,
      buildAgent: async (request: Parameters<typeof original>[0]) => {
        const built = await original(request);
        return { ...built, agent: { ...built.agent, compactor: { maybeCompact: async () => null } } };
      },
    };
    const controller = await createController(deps, OPTIONS);

    controller.submit("/compact");
    await until(() => transcript(controller).includes("only compacts on its own"), "the answer");
    await controller.close();
  });

  test("/compact tells an empty summary from a short session", async () => {
    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({ meta: { source: "chat" }, messages: threeTurns() });
    const workspace = await fakeDeps({
      store,
      session: seeded,
      compaction: {
        contextLimit: 1_000_000,
        policy: { keepLastTurns: 1, bufferTokens: 0, summaryMaxTokens: 100, reserveOutputTokens: 0 },
        summary: "   ",
      },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/compact");
    await until(() => transcript(controller).includes("came back empty"), "the answer");

    // Nothing was rewritten and nothing was logged as a compaction.
    expect(controller.session.messages).toHaveLength(6);
    const records = (await store.records("seeded")) ?? [];
    expect(records.some((record) => record.type === "compaction")).toBe(false);
    await controller.close();
  });

  /**
   * The half worth testing is what it writes. History is rebuilt from the
   * decision through the one function that defines it, and the records have to
   * be the pair the loop writes — a `compaction` record and the `usage` the
   * summarizing call cost, in that order.
   */
  test("/compact summarizes, and writes what a reload would replay", async () => {
    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({
      meta: { source: "chat" },
      messages: [
        userMessage("one"),
        { role: "assistant", content: "the first answer, at some length" },
        userMessage("two"),
        { role: "assistant", content: "the second answer, also long enough to count" },
        userMessage("three"),
        { role: "assistant", content: "the third answer" },
      ],
    });

    const workspace = await fakeDeps({
      store,
      session: seeded,
      compaction: {
        contextLimit: 100,
        policy: { keepLastTurns: 1, bufferTokens: 0, summaryMaxTokens: 100, reserveOutputTokens: 0 },
        summary: "## Goal\nkeep going",
      },
    });
    const controller = await createController(workspace.deps, OPTIONS);
    // Over the threshold by the provider's count, with room for the last turn in the tail budget.
    controller.store.update({ lastInputTokens: 1_000 });

    controller.submit("/compact");
    await until(() => transcript(controller).includes("compacted"), "the summary");

    const messages = controller.session.messages;
    expect(messages.length).toBe(3);
    expect(JSON.stringify(messages[0])).toContain("keep going");

    const records = (await store.records("seeded")) ?? [];
    const written = records.filter(
      (record) => record.type === "compaction" || record.type === "usage",
    );
    expect(written.map((record) => record.type)).toEqual(["compaction", "usage"]);
    expect(written[0]).toMatchObject({ keptMessages: 2, droppedMessages: 4 });
    await controller.close();
  });

  /** Tens of silent seconds read as a hang, and a hang gets Esc. */
  test("a summary written mid-turn shows while it runs and goes when it lands", async () => {
    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({
      meta: { source: "chat" },
      messages: [
        userMessage("one"),
        { role: "assistant", content: "the first answer, at some length" },
        userMessage("two"),
        { role: "assistant", content: "the second answer, also long enough to count" },
      ],
    });
    const workspace = await fakeDeps({
      store,
      session: seeded,
      compaction: {
        contextLimit: 10,
        policy: { keepLastTurns: 1, bufferTokens: 0, summaryMaxTokens: 100, reserveOutputTokens: 0 },
        summary: "## Goal\nkeep going",
      },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    const tails: string[] = [];
    const unsubscribe = controller.store.subscribe(() => {
      tails.push(stripAnsi(controller.store.get().pending.map((line) => line.text).join("\n")));
    });
    controller.submit("three");
    await until(() => transcript(controller).includes("hello"), "the answer");
    unsubscribe();

    expect(tails.some((tail) => tail.includes("compacting the conversation"))).toBe(true);
    expect(transcript(controller)).toContain("compacted");
    expect(stripAnsi(controller.store.get().pending.map((line) => line.text).join(""))).not.toContain(
      "compacting",
    );
    await controller.close();
  });

  test("an unknown command is refused rather than sent to the model", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("/nope");
    await until(() => transcript(controller).includes("unknown command"), "the refusal");
    expect(controller.session.messages).toEqual([]);
    await controller.close();
  });

  test("/quit sets the exit code the front end leaves with", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("/quit");
    await until(() => controller.store.get().exitCode === 0, "the exit code");
    await controller.close();
  });

  /**
   * What `--continue`, `--session` and `/resume` all land on.
   *
   * The complaint: a conversation came back as its own source — `##`, `**`,
   * backticks — while the very same words had arrived rendered when they were
   * streaming. Two roads to one look, and only one of them had a renderer on it.
   * Asserted through the controller rather than the formatter because
   * the bug was in the wiring, not in the markdown.
   */
  test("a resumed conversation reads like the turn that produced it", async () => {
    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({
      meta: { source: "chat" },
      messages: [
        userMessage("what is it"),
        {
          role: "assistant",
          content: `## The answer\n\nIt is **important**.\n\n${"long ".repeat(1_000)}`,
        },
      ],
    });

    const workspace = await fakeDeps({ store, session: seeded });
    const controller = await createController(workspace.deps, OPTIONS);
    await until(() => transcript(controller).includes("The answer"), "the replayed history");

    const replayed = transcript(controller);
    expect(replayed).not.toContain("**important**");
    expect(replayed).toContain("important");

    // And the end of it survived. The cap used to be on the whole message, so
    // the last answer — the one somebody came back to read — stopped at two
    // thousand characters.
    expect(replayed).not.toContain("(truncated)");
    expect(replayed.length).toBeGreaterThan(5_000);

    // The prompt is left as typed: it is not the model's markdown.
    expect(replayed).toContain("what is it");
    await controller.close();
  });

  /**
   * A table is fitted to the width it is drawn at, so it has to reach the frame
   * as a table — live and after a restart alike, or a resumed one would come
   * back fitted to nothing and scatter the way it once did.
   */
  test("a table stays a table in the transcript, live and replayed", async () => {
    const answer = "Scores:\n\n| name | score |\n|---|---|\n| first | 8 |\n\nDone.";
    const tableRows = (controller: Controller) =>
      controller.store.get().transcript.filter((line) => line.table !== undefined);

    const live = await fakeDeps({ steps: [{ text: answer }] });
    const first = await createController(live.deps, OPTIONS);
    first.submit("rate it");
    await idle(first);
    // Header, rule and one row, each its own line, the row text at natural width.
    expect(tableRows(first).map((line) => stripAnsi(line.text).trim())).toEqual([
      "name  │ score",
      "──────┼──────",
      "first │ 8",
    ]);
    await first.close();

    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({
      meta: { source: "chat" },
      messages: [userMessage("rate it"), { role: "assistant", content: answer }],
    });
    const resumed = await createController((await fakeDeps({ store, session: seeded })).deps, OPTIONS);
    await until(() => transcript(resumed).includes("Done."), "the replayed history");
    expect(tableRows(resumed)).toHaveLength(3);
    await resumed.close();
  });

  /**
   * A replay shows what the stream showed, and the stream heads the prompt and
   * nothing else. `assistant`, `tool` and `(reasoning)` were three ways for a
   * resumed conversation to read unlike the one that produced it — the last of
   * them printing a part's *type* where its content belongs.
   */
  test("a replay carries no headers the live stream never writes", async () => {
    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({
      meta: { source: "chat" },
      messages: [
        userMessage("look around"),
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "let me think about this" },
            { type: "tool-call", toolCallId: "c1", toolName: "list_dir", input: { path: "." } },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c1",
              toolName: "list_dir",
              output: { type: "text", value: "{}" },
            },
          ],
        },
        { role: "assistant", content: "Found it." },
      ],
    });

    const workspace = await fakeDeps({ store, session: seeded });
    const controller = await createController(workspace.deps, OPTIONS);
    await until(() => transcript(controller).includes("Found it."), "the replayed history");

    const lines = controller.store.get().transcript.map((line) => line.text);
    expect(lines).not.toContain("assistant");
    expect(lines).not.toContain("tool");
    expect(lines).not.toContain("(reasoning)");
    // The model's reasoning is not shown live either, so it is not shown here.
    expect(lines.join("\n")).not.toContain("let me think");

    // What the stream *does* write stays: a resumed prompt wears the same
    // marker a fresh one does (step 9), and a call reads as it did live — a dot,
    // its answer hanging under it, both wearing the tool accent, no blank between.
    expect(lines.join("\n")).toContain("❯ look around");
    expect(lines).not.toContain("user");
    const transcriptLines = controller.store.get().transcript;
    const call = transcriptLines.findIndex((line) => stripAnsi(line.text) === '● list_dir({"path":"."})');
    expect(call).toBeGreaterThan(-1);
    expect(transcriptLines[call]?.lead).toBe(2);
    expect(stripAnsi(transcriptLines[call + 1]?.text ?? "")).toBe("  ⎿ {}");
    expect(transcriptLines[call]?.role).toBe("tool");
    expect(transcriptLines[call + 1]?.role).toBe("tool");
    // The model's words stand apart from the tools: a blank row, then a dot.
    expect(transcriptLines[call + 2]?.text).toBe("");
    expect(stripAnsi(transcriptLines[call + 3]?.text ?? "")).toBe("● Found it.");
    expect(transcriptLines[call + 3]?.lead).toBe(2);
    await controller.close();
  });

  /**
   * What the stream drew besides the messages lives in records of its own — the
   * clock in `ts`, the verdict, the diff, how the turn ended — and a replay that
   * read only messages lost all four.
   */
  test("a replay draws what the log kept beside the messages", async () => {
    const store = createMemorySessionStore({ newId: () => "seeded" });
    const seeded = await store.create({ meta: { source: "chat" } });
    await store.append(seeded.id, [
      { type: "message", message: userMessage("fix it") },
      { type: "usage", usage: { inputTokens: 100, outputTokens: 5 } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "c1", toolName: "edit_file", input: { path: "a.ts" } }],
        },
      },
      {
        type: "approval",
        toolCallId: "c1",
        toolName: "edit_file",
        decision: "approved",
        decidedBy: "classifier",
        reason: "in scope",
      },
      { type: "change", toolCallId: "c1", change: { path: "a.ts", startLine: 3, before: "old", after: "new" } },
      {
        type: "message",
        message: {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c1",
              toolName: "edit_file",
              output: { type: "text", value: '{"replacements":1}' },
            },
          ],
        },
      },
      { type: "usage", usage: { inputTokens: 200, outputTokens: 7 } },
      { type: "message", message: { role: "assistant", content: "Fixed." } },
      { type: "finish", reason: "stop" },
      { type: "message", message: userMessage("again") },
      {
        type: "finish",
        reason: "error",
        error: { code: "provider/rate-limited", message: "slow down", details: {} },
      },
    ]);
    const session = (await store.get(seeded.id)) ?? seeded;

    const workspace = await fakeDeps({ store, session });
    const controller = await createController(workspace.deps, OPTIONS);
    await until(() => transcript(controller).includes("slow down"), "the replayed history");

    const lines = controller.store.get().transcript;
    const text = lines.map((line) => stripAnsi(line.text));
    const prompt = lines.find((line) => stripAnsi(line.text).includes("fix it"));
    expect(stripAnsi(prompt?.right ?? "")).toMatch(/^\d\d:\d\d$/);
    // The verdict hangs from the call; the result and its diff line up behind it.
    expect(text).toContain("  ⎿ approved by classifier — in scope");
    expect(text).toContain("      3 - old");
    expect(text).toContain("      3 + new");
    expect(text).toContain("stop  300 in, 12 out");
    // A failed turn ends on its error, as it did live, not on a second stop line.
    expect(text).toContain("provider/rate-limited: slow down");
    expect(text.filter((line) => line.startsWith("stop"))).toHaveLength(1);
    await controller.close();
  });

  test("leaving by Ctrl+C reports 0 and names the session", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);
    controller.requestExit();
    expect(controller.store.get().exitCode).toBe(0);
    expect(transcript(controller)).toContain(workspace.deps.session.id);
    await controller.close();
  });
});

describe("/auto and /yolo", () => {
  test("say the same word twice to go back to ask", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/auto");
    await until(() => controller.store.get().permission === "auto", "the mode to change");

    controller.submit("/auto");
    await until(() => controller.store.get().permission === "ask", "the mode to come back");
    await controller.close();
  });

  test("a mode the session cannot reach is refused, with what is missing", async () => {
    const workspace = await fakeDeps({ modes: ["ask", "auto"] });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/yolo");
    await until(() => transcript(controller).includes("--yolo"), "the refusal");
    expect(controller.store.get().permission).toBe("ask");
    await controller.close();
  });

  test("auto without a classifier says why rather than pretending", async () => {
    const workspace = await fakeDeps({ classifierProblem: "model/unknown-alias" });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/auto");
    await until(() => transcript(controller).includes("model/unknown-alias"), "the reason");
    // Switching would leave the bar saying `auto` while every call still asks.
    expect(controller.store.get().permission).toBe("ask");
    await controller.close();
  });
});

describe("/tools and /doctor", () => {
  test("run the host's command and report against the live mode", async () => {
    const asked: { name: string; yolo: boolean }[] = [];
    const workspace = await fakeDeps({
      modes: ["ask", "auto", "yolo"],
      report: async (name, context) => {
        asked.push({ name, yolo: context.yolo });
        return [`${name} says so`];
      },
    });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/yolo");
    await until(() => controller.store.get().permission === "yolo", "the mode to change");

    controller.submit("/tools");
    await until(() => transcript(controller).includes("tools says so"), "the report");
    // The mode the session is in now, not the one it started in: this is the
    // screen people check to find out what the policy would allow.
    expect(asked).toEqual([{ name: "tools", yolo: true }]);
    await controller.close();
  });

  test("a host without those commands says so instead of failing", async () => {
    const workspace = await fakeDeps();
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/doctor");
    await until(() => transcript(controller).includes("not available"), "the note");
    await controller.close();
  });
});

describe("MCP servers", () => {
  /** A host's servers, which the test moves between states and the panel follows. */
  function servers(initial: McpServerStatus[]) {
    let status = initial;
    const listeners = new Set<() => void>();
    const calls: string[] = [];
    const set = (next: McpServerStatus[]): void => {
      status = next;
      for (const listener of listeners) listener();
    };
    const mcp: NonNullable<TuiDeps["mcp"]> = {
      status: () => status,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      reconnect: async (name) => {
        calls.push(`reconnect ${name}`);
      },
      tools: async (name) => [`mcp__${name}__search`, `mcp__${name}__read`],
      setEnabled: async (name, enabled) => {
        calls.push(`${enabled ? "on" : "off"} ${name}`);
        return "/project/.wraith/config.local.json";
      },
    };
    return { mcp, calls, set, listening: () => listeners.size };
  }

  const docs: McpServerStatus = { name: "docs", state: "connected", transport: "http", tools: 2 };
  const db: McpServerStatus = { name: "db", state: "failed", transport: "stdio", tools: 0, error: "exited\nno DATABASE_URL" };

  test("/mcp without servers says how to add one", async () => {
    const controller = await createController((await fakeDeps()).deps, OPTIONS);

    controller.submit("/mcp");

    expect(transcript(controller)).toContain("mcp add");
    expect(controller.store.get().overlay).toBeUndefined();
    await controller.close();
  });

  test("/mcp lists each server with its state, and follows it while open", async () => {
    const host = servers([db, docs]);
    const controller = await createController((await fakeDeps({ mcp: host.mcp })).deps, OPTIONS);

    controller.submit("/mcp");
    const rows = () => controller.store.get().overlay?.rows ?? [];
    expect(controller.store.get().overlay?.kind).toBe("mcp");
    expect(rows().map((row) => [row.label, stripAnsi(row.hint ?? "")])).toEqual([
      ["db", "failed: exited"],
      ["docs", "2 tools"],
    ]);

    host.set([{ name: "db", state: "connected", transport: "stdio", tools: 5 }, docs]);
    expect(stripAnsi(rows()[0]?.hint ?? "")).toBe("5 tools");

    controller.closeOverlay();
    host.set([db, docs]);
    expect(host.listening()).toBe(0);
    await controller.close();
  });

  test("a server's actions: the whole error, reconnect, and turning it off here", async () => {
    const host = servers([db, docs]);
    const controller = await createController((await fakeDeps({ mcp: host.mcp })).deps, OPTIONS);

    controller.submit("/mcp");
    controller.acceptOverlay(0);
    const actions = () => (controller.store.get().overlay?.rows ?? []).map((row) => row.value);
    expect(controller.store.get().overlay?.kind).toBe("mcp-server");
    expect(actions()).toEqual(["reconnect", "error", "off"]);

    controller.acceptOverlay(1);
    expect(transcript(controller)).toContain("no DATABASE_URL");

    controller.submit("/mcp");
    controller.acceptOverlay(0);
    controller.acceptOverlay(2);
    await until(() => host.calls.includes("off db"), "the setting written");
    await until(() => transcript(controller).includes("db turned off in /project/.wraith/config.local.json"), "the note");

    controller.submit("/mcp");
    controller.acceptOverlay(0);
    controller.acceptOverlay(0);
    await until(() => host.calls.includes("reconnect db"), "the reconnect");
    await controller.close();
  });

  test("a list stops following when it closes, whoever closes it, or another opens in its place", async () => {
    const host = servers([docs]);
    const controller = await createController((await fakeDeps({ mcp: host.mcp })).deps, OPTIONS);
    const title = (): string => stripAnsi(controller.store.get().overlay?.title ?? "");

    controller.submit("/mcp");
    expect(host.listening()).toBe(1);

    // The server's actions follow on their own; the list under them stopped.
    controller.acceptOverlay(0);
    expect(host.listening()).toBe(1);
    host.set([{ ...docs, tools: 3 }]);
    expect(title()).toBe("docs · 3 tools");

    controller.closeOverlay();
    expect(controller.store.get().overlay?.kind).toBe("mcp");
    expect(host.listening()).toBe(1);
    controller.closeOverlay();
    expect(host.listening()).toBe(0);

    // `Ctrl+L` writes `overlay: undefined` itself, and stops it all the same.
    controller.submit("/mcp");
    controller.repaint();
    expect(host.listening()).toBe(0);
    await controller.close();
  });

  test("Esc from a server's actions goes back to the list", async () => {
    const host = servers([docs]);
    const controller = await createController((await fakeDeps({ mcp: host.mcp })).deps, OPTIONS);

    controller.submit("/mcp");
    controller.acceptOverlay(0);
    controller.closeOverlay();

    expect(controller.store.get().overlay?.kind).toBe("mcp");
    await controller.close();
  });

  test("a server that needs a sign-in offers one, and a wrong address only asks again", async () => {
    const wiki: McpServerStatus = { name: "wiki", state: "needs-sign-in", transport: "http", tools: 0 };
    const host = servers([wiki]);
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    host.mcp.signIn = async (name) => {
      host.calls.push(`sign in ${name}`);
      return {
        url: "https://auth.example/authorize?client_id=x",
        listening: true,
        done,
        paste: async (address) => {
          if (address !== "http://127.0.0.1:5000/callback?code=c&state=s") throw new Error("This address belongs to another sign-in.");
          finish();
        },
        cancel: () => undefined,
      };
    };
    const controller = await createController((await fakeDeps({ mcp: host.mcp })).deps, OPTIONS);

    controller.submit("/mcp");
    expect(stripAnsi(controller.store.get().overlay?.rows[0]?.hint ?? "")).toBe("needs a sign-in");
    controller.acceptOverlay(0);
    expect((controller.store.get().overlay?.rows ?? []).map((row) => row.value)).toEqual(["sign-in", "reconnect", "off"]);
    controller.acceptOverlay(0);

    await until(() => controller.store.get().entry?.title === "sign in to wiki", "the field for the address");
    expect(transcript(controller)).toContain("https://auth.example/authorize?client_id=x");
    controller.typeEntry("http://127.0.0.1:5000/callback?code=c&state=old");
    controller.acceptEntry();
    await until(() => transcript(controller).includes("belongs to another sign-in"), "the reason");
    await until(() => controller.store.get().entry?.title === "sign in to wiki", "the field again");

    controller.typeEntry("http://127.0.0.1:5000/callback?code=c&state=s");
    controller.acceptEntry();
    await until(() => transcript(controller).includes("signed in to wiki"), "the sign-in");
    expect(controller.store.get().entry).toBeUndefined();
    await controller.close();
  });

  test("a connected server lists the names its tools are called by", async () => {
    const host = servers([docs]);
    const controller = await createController((await fakeDeps({ mcp: host.mcp })).deps, OPTIONS);

    controller.submit("/mcp");
    controller.acceptOverlay(0);
    controller.acceptOverlay(1);

    await until(() => transcript(controller).includes("mcp__docs__read"), "the tool names");
    expect(controller.store.get().overlay).toBeUndefined();
    await controller.close();
  });

  test("the notice of tools on demand is one line, not the list", async () => {
    const inbox = createInbox();
    const workspace = await fakeDeps({ runtime: () => ({ inbox, tasks: createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-mcp"), inbox }) }) });
    const controller = await createController(workspace.deps, OPTIONS);

    inbox.push({
      type: "message",
      message: hostMessage(onDemandNotice(["mcp__docs__read", "mcp__docs__search", "mcp__db__query"])),
    });
    controller.submit("go");
    await until(() => transcript(controller).includes("tools on demand"), "the notice");

    expect(transcript(controller)).toContain("tools on demand: mcp__docs (2), mcp__db (1)");
    expect(transcript(controller)).not.toContain("mcp__docs__search");
    await controller.close();
  });

  test("the instruction files are one line naming them, not their text", async () => {
    const inbox = createInbox();
    const workspace = await fakeDeps({ runtime: () => ({ inbox, tasks: createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-mcp"), inbox }) }) });
    const controller = await createController(workspace.deps, OPTIONS);

    inbox.push({
      type: "message",
      message: instructionsMessage('<file path="/work/AGENTS.md">\nUse bun, not npm.\n</file>', false),
    });
    controller.submit("go");
    await until(() => transcript(controller).includes("instructions:"), "the line");

    expect(transcript(controller)).toContain("instructions: /work/AGENTS.md");
    expect(transcript(controller)).not.toContain("Use bun, not npm.");
    await controller.close();
  });
});

describe("background tasks", () => {
  /** The pair a host gives: the registry reports into the inbox the conversation reads. */
  function pair() {
    const inbox = createInbox();
    const tasks = createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-tasks"), inbox });
    return { inbox, tasks, runtime: () => ({ inbox, tasks }) };
  }

  /** A task as a tool leaves it: running, and ending when the test says so. */
  function startTask(tasks: TaskRegistry, label: string) {
    let finish!: (output: unknown) => void;
    const task = tasks.open({ toolName: "bash", toolCallId: "c9", label, log: false });
    task.background(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    return { id: task.id, finish };
  }

  test("one that ends while nobody types gets a turn of its own", async () => {
    const { tasks, runtime } = pair();
    const workspace = await fakeDeps({ steps: [{ text: "first" }, { text: "the server is up" }], runtime });
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("start it");
    await idle(controller);

    const task = startTask(tasks, "npm run dev");
    await until(() => controller.store.get().tasksRunning === 1, "the footer count");
    task.finish({ exitCode: 0 });

    await until(() => transcript(controller).includes("the server is up"), "the answer to the task");
    await idle(controller);
    expect(controller.store.get().tasksRunning).toBe(0);
    const records = (await workspace.store.records(controller.session.id)) ?? [];
    expect(records.some((entry) => entry.type === "task" && entry.state === "finished")).toBe(true);
    await controller.close();
  });

  test("a call that needs approval in a turn the task started still asks", async () => {
    const { tasks, runtime } = pair();
    const workspace = await fakeDeps({
      steps: [
        { text: "first" },
        { toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "checked" },
      ],
      runtime,
    });
    const controller = await createController(workspace.deps, OPTIONS);
    controller.submit("start it");
    await idle(controller);

    startTask(tasks, "npm test").finish("passed");
    await until(() => controller.store.get().approval !== undefined, "the approval card");
    controller.answerApproval({ decision: "approved" });
    await until(() => transcript(controller).includes("checked"), "the answer");
    await idle(controller);
    expect(workspace.executed).toContain("probe");
    await controller.close();
  });

  test("/tasks lists what runs, and Ctrl+X stops it", async () => {
    const { tasks, runtime } = pair();
    const workspace = await fakeDeps({ runtime });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("/tasks");
    await until(() => transcript(controller).includes("no background tasks"), "the empty answer");

    const task = startTask(tasks, "npm run dev");
    controller.submit("/tasks");
    const overlay = controller.store.get().overlay;
    expect(overlay?.kind).toBe("tasks");
    expect(overlay?.rows[0]?.label).toBe("npm run dev");
    expect(stripAnsi(overlay?.rows[0]?.hint ?? "")).toMatch(/· running$/);

    // `Enter` opens an agent; a task that is none says so and goes on running.
    controller.acceptOverlay();
    expect(transcript(controller)).toContain(`task ${task.id} is not an agent`);
    expect(tasks.list().find((entry) => entry.id === task.id)?.status).toBe("running");

    expect(controller.overlayKey("x")).toBe(true);
    expect(transcript(controller)).toContain(`stopped task ${task.id}`);
    expect(tasks.list().find((entry) => entry.id === task.id)?.status).toBe("stopped");
    // How long it ran, not a count that goes on from its start.
    expect(stripAnsi(controller.store.get().overlay?.rows[0]?.hint ?? "")).toMatch(/^ran .+ · stopped$/);
    await controller.close();
  });

  test("/tasks counts on while it is open, and shows a task that ends without a key", async () => {
    const { tasks, runtime } = pair();
    const workspace = await fakeDeps({ runtime });
    const controller = await createController(workspace.deps, OPTIONS);
    const task = startTask(tasks, "npm run dev");
    controller.submit("/tasks");
    const hint = (): string => stripAnsi(controller.store.get().overlay?.rows[0]?.hint ?? "");

    const opened = hint();
    for (let waited = 0; hint() === opened && waited < 3_000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(hint()).not.toBe(opened);
    expect(hint()).toMatch(/· running$/);

    task.finish({ exitCode: 0 });
    await until(() => /^ran .+ · finished$/.test(hint()), "the ended row");
    await controller.close();
  });

  test("a task the last process left running is announced as gone with the next turn", async () => {
    const { runtime } = pair();
    const store = createMemorySessionStore();
    const session = await store.create({ messages: [userMessage("earlier")] });
    await store.append(session.id, [
      { type: "task", id: "k3f9qa", label: "npm run dev", state: "started", toolName: "bash", toolCallId: "c1" },
    ]);
    const workspace = await fakeDeps({ steps: [{ text: "noted" }], store, session, runtime });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("carry on");
    await idle(controller);

    const records = (await store.records(session.id)) ?? [];
    expect(records.some((entry) => entry.type === "task" && entry.id === "k3f9qa" && entry.state === "lost")).toBe(
      true,
    );
    await controller.close();
  });
});

describe("watching an agent", () => {
  /** What the frame draws, and what the session itself holds underneath. */
  const shown = (controller: Controller): string =>
    (controller.store.get().agentView?.transcript ?? []).map((line) => stripAnsi(line.text)).join("\n");

  async function watched(
    agentSteps: readonly ScriptedStep[],
    options: { steps?: readonly ScriptedStep[]; store?: SessionStore; tasks?: TaskRegistry } = {},
  ) {
    const store = options.store ?? createMemorySessionStore();
    const session = await store.create({ meta: { source: "chat" } });
    const agent = await fakeAgent({ store, parent: session.id, steps: agentSteps });
    const inbox = createInbox();
    const tasks = options.tasks ?? createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-agents"), inbox });
    const workspace = await fakeDeps({
      store,
      session,
      steps: options.steps ?? [{ text: "hello" }],
      runtime: () => ({ inbox, tasks, subagents: agent.subagents }),
    });
    const controller = await createController({ ...workspace.deps, mode: "fullscreen" }, OPTIONS);
    return { agent, controller, workspace };
  }

  test("a finished agent opens in place of the session, and Esc gives the session back", async () => {
    const { agent, controller } = await watched([{ text: "The parser is fine." }]);
    await agent.conversation.send("read the parser");

    controller.submit("zebra crossing");
    await idle(controller);
    controller.store.update({ scroll: 3 });

    await controller.watchAgent(agent.id);
    const view = controller.store.get().agentView;
    expect(view?.label).toBe("explore · read the parser");
    expect(shown(controller)).toContain("read the parser");
    expect(shown(controller)).toContain("The parser is fine.");
    // Drawn from the agent's log only: the session's lines stay the session's.
    expect(shown(controller)).not.toContain("zebra crossing");
    expect(transcript(controller)).not.toContain("The parser is fine.");
    expect(controller.store.get().scroll).toBe(0);

    controller.closeAgent();
    expect(controller.store.get().agentView).toBeUndefined();
    expect(controller.store.get().scroll).toBe(3);
    await controller.close();
  });

  test("an agent's turn is drawn live, while the session's own turn writes to its own transcript", async () => {
    const { agent, controller } = await watched([{ text: "first answer" }, { text: "live answer" }], {
      steps: [{ text: "the session's answer" }],
    });
    await agent.conversation.send("start");
    await controller.watchAgent(agent.id);

    const working: boolean[] = [];
    const off = controller.store.subscribe(() => {
      working.push(controller.store.get().agentView?.activity !== undefined);
    });
    controller.submit("meanwhile");
    await agent.conversation.send("go on");
    await idle(controller);
    off();

    expect(shown(controller)).toContain("live answer");
    expect(shown(controller)).not.toContain("the session's answer");
    expect(transcript(controller)).toContain("the session's answer");
    expect(transcript(controller)).not.toContain("live answer");
    // The activity line followed the agent, and stopped with its turn.
    expect(working).toContain(true);
    expect(controller.store.get().agentView?.activity).toBeUndefined();
    await controller.close();
  });

  /**
   * A record is announced after it is written. One written while the log was
   * read can be missing from what came back, and its event already gone by the
   * time the view follows the agent: the answer would be nowhere on screen.
   */
  test("a turn that ends while the log is read is read again, not lost", async () => {
    const inner = createMemorySessionStore();
    let agent: FakeAgent | undefined;
    let reads = 0;
    const store: SessionStore = {
      ...inner,
      records: async (id) => {
        const before = await inner.records(id);
        if (!id.endsWith(".agent-1")) return before;
        reads += 1;
        if (reads === 1) await agent?.conversation.send("read the parser");
        return before;
      },
    };
    const setup = await watched([{ text: "The parser is fine." }], { store });
    agent = setup.agent;

    await setup.controller.watchAgent(setup.agent.id);
    expect(shown(setup.controller)).toContain("The parser is fine.");
    await setup.controller.close();
  });

  test("a step under way when the view opens is drawn once it is written", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = createMemorySessionStore();
    const session = await store.create({ meta: { source: "chat" } });
    const agent = await fakeAgent({
      store,
      parent: session.id,
      hold,
      steps: [
        { text: "Looking first.", toolCalls: [{ toolCallId: "c1", toolName: "probe", input: {} }] },
        { text: "All done." },
      ],
    });
    const inbox = createInbox();
    const tasks = createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-agents"), inbox });
    const workspace = await fakeDeps({
      store,
      session,
      runtime: () => ({ inbox, tasks, subagents: agent.subagents }),
    });
    const controller = await createController({ ...workspace.deps, mode: "fullscreen" }, OPTIONS);

    let started = false;
    agent.subagents.subscribe(({ event }) => {
      if (event.type === "step-start") started = true;
    });
    const turn = agent.conversation.send("look around");
    await until(() => started, "the agent's first step");
    await controller.watchAgent(agent.id);
    release();
    await turn;

    expect(shown(controller)).toContain("Looking first.");
    expect(shown(controller)).toContain("probe");
    expect(shown(controller)).toContain("All done.");
    // Drawn once: from the log, not again from the events that announced it.
    expect(shown(controller).split("Looking first.").length).toBe(2);
    await controller.close();
  });

  /** The same, when the step under way is the last: no next step to start drawing from. */
  test("an answer under way when the view opens is drawn when the turn ends", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = createMemorySessionStore();
    const session = await store.create({ meta: { source: "chat" } });
    const agent = await fakeAgent({ store, parent: session.id, hold, steps: [{ text: "The parser is fine." }] });
    const inbox = createInbox();
    const tasks = createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-agents"), inbox });
    const workspace = await fakeDeps({
      store,
      session,
      runtime: () => ({ inbox, tasks, subagents: agent.subagents }),
    });
    const controller = await createController({ ...workspace.deps, mode: "fullscreen" }, OPTIONS);

    let started = false;
    agent.subagents.subscribe(({ event }) => {
      if (event.type === "step-start") started = true;
    });
    const turn = agent.conversation.send("read the parser");
    await until(() => started, "the agent's step");
    await controller.watchAgent(agent.id);
    release();
    await turn;

    await until(() => shown(controller).includes("The parser is fine."), "the answer");
    expect(shown(controller)).toContain("stop");
    expect(controller.store.get().agentView?.activity).toBeUndefined();
    await controller.close();
  });

  test("Enter on an agent's row in /tasks opens it, and the list closes", async () => {
    const inbox = createInbox();
    const tasks = createTaskRegistry({ dir: join(tmpdir(), "wraith-tui-agents"), inbox });
    const task = tasks.open({ toolName: "subagent", toolCallId: "c1", label: "explore", log: false });
    task.background(new Promise(() => undefined));
    const store = createMemorySessionStore();
    const session = await store.create({ meta: { source: "chat" } });
    const agent = await fakeAgent({ store, parent: session.id, steps: [{ text: "found it" }], id: task.id });
    await agent.conversation.send("look");
    const workspace = await fakeDeps({
      store,
      session,
      runtime: () => ({ inbox, tasks, subagents: agent.subagents }),
    });
    const controller = await createController({ ...workspace.deps, mode: "fullscreen" }, OPTIONS);

    controller.submit("/tasks");
    controller.acceptOverlay();
    await until(() => controller.store.get().agentView !== undefined, "the agent's conversation");
    expect(controller.store.get().agentView?.id).toBe(task.id);
    expect(controller.store.get().overlay).toBeUndefined();
    expect(shown(controller)).toContain("found it");
    // Opening is not stopping.
    expect(tasks.list()[0]?.status).toBe("running");
    await controller.close();
  });

  test("the classic frame says it cannot show an agent, and shows nothing", async () => {
    const { agent, controller } = await watched([{ text: "The parser is fine." }]);
    controller.store.update({ frame: "classic" });

    await controller.watchAgent(agent.id);
    expect(controller.store.get().agentView).toBeUndefined();
    expect(transcript(controller)).toContain("the classic frame cannot show an agent's conversation");
    await controller.close();
  });

  test("a new session closes the agent on screen", async () => {
    const { agent, controller } = await watched([{ text: "The parser is fine." }]);
    await controller.watchAgent(agent.id);
    expect(controller.store.get().agentView).toBeDefined();

    controller.submit("/new");
    await until(() => controller.store.get().agentView === undefined, "the agent to close");
    await controller.close();
  });
});

describe("before there is a model", () => {
  test("a prompt is refused with a pointer to /model, and /rename still names the session", async () => {
    const workspace = await fakeDeps({ defaultFails: new AgentError("model/not-configured", "No model selected.") });
    const controller = await createController(workspace.deps, OPTIONS);

    controller.submit("hello");
    expect(transcript(controller)).toContain("no model selected");

    controller.submit("/rename Plans");
    await until(() => transcript(controller).includes("renamed to Plans"), "the rename");
    expect((await workspace.store.list()).some((entry) => entry.title === "Plans")).toBe(true);
    await controller.close();
  });
});

async function untilTitled(
  workspace: FakeWorkspace,
  id: string,
  title: string,
): Promise<void> {
  await until(async () => {
    const summaries = await workspace.store.list();
    return summaries.some((entry) => entry.id === id && entry.title === title);
  }, `the session to be named "${title}"`);
}
