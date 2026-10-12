import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  configSchema,
  type ApprovalContext,
  type ApprovalHandler,
  type ApprovalRequest,
  type Config,
} from "@wraith-ai/core";
import { approvalModes, terminalApproval } from "../src/approval";
import { captureIO } from "../src/io";

/**
 * L1 — the terminal prompt, and only that.
 *
 * Reading a keypress needs a terminal, so what is testable without one is the
 * rule around it: anything that is not clearly a yes is a no. Composing
 * handlers moved to the core with `chainApproval`; its tests moved with it.
 */

const request: ApprovalRequest = {
  approvalId: "a1",
  toolCallId: "c1",
  toolName: "bash",
  input: { command: "ls" },
  danger: "exec",
  claim: {},
  summary: "bash ls",
};

const context: ApprovalContext = { sessionId: "s1", runId: "r1", messages: [] };

describe("the terminal prompt", () => {
  const answering = (...answers: string[]) => {
    const io = captureIO({ interactive: true });
    const asked: string[] = [];
    let index = 0;
    const approval = terminalApproval(io, {
      question: async (prompt) => {
        asked.push(prompt);
        return answers[index++] ?? "";
      },
    });
    return { io, asked, approval };
  };

  test("accepts an explicit yes", async () => {
    const { approval } = answering("y");
    expect(await approval.handler(request, context)).toMatchObject({ decision: "approved" });
  });

  /**
   * The rule this protects: a prompt that reads a stray keypress as consent is
   * worse than having no prompt at all.
   */
  test.each(["n", "", "  ", "maybe", "Y E S", "yolo"])(
    "treats %p as a refusal",
    async (answer) => {
      const { approval } = answering(answer);
      expect(await approval.handler(request, context)).toMatchObject({ decision: "denied" });
    },
  );

  test("is case- and whitespace-insensitive about yes", async () => {
    const { approval } = answering("  YES  ");
    expect(await approval.handler(request, context)).toMatchObject({ decision: "approved" });
  });

  // A real stream with the two things readline asks a terminal for; a
  // hand-written emitter would not be read the way stdin is.
  const fakeTerminal = () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    let written = "";
    output.on("data", (chunk: Buffer) => {
      written += chunk.toString("utf8");
    });
    const prompts = (): number => written.split("allow?").length - 1;
    const asked = async (count: number): Promise<void> => {
      for (let waited = 0; prompts() < count; waited += 5) {
        if (waited > 2_000) throw new Error(`prompt ${String(count)} never appeared: ${written}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    return { input, output, asked };
  };

  test("Ctrl+C at the prompt refuses, interrupts the run, and the next question still asks", async () => {
    const terminal = fakeTerminal();
    let interrupts = 0;
    const approval = terminalApproval(captureIO({ interactive: true }), {
      streams: terminal,
      interrupt: () => {
        interrupts += 1;
      },
    });

    const first = approval.handler(request, context);
    await terminal.asked(1);
    terminal.input.write("\x03");
    expect(await first).toMatchObject({ decision: "denied", reason: "interrupted at the prompt" });
    expect(interrupts).toBe(1);

    const second = approval.handler(request, context);
    await terminal.asked(2);
    terminal.input.write("y\r");
    expect(await second).toMatchObject({ decision: "approved" });
    approval.close();
  });

  test("'a' approves the rest of the run without asking again", async () => {
    const { approval, asked } = answering("a");

    expect(await approval.handler(request, context)).toMatchObject({ decision: "approved" });
    expect(await approval.handler(request, context)).toMatchObject({ decision: "approved" });
    expect(asked).toHaveLength(1);
  });

  test("asks on stderr, so redirecting stdout does not hide the question", async () => {
    const { approval, io } = answering("n");
    await approval.handler(request, context);

    expect(io.stdout()).toBe("");
    expect(io.stderr()).toContain("bash ls");
    approval.close();
  });

  test("a write is asked about with its diff, not its arguments", async () => {
    const { approval, io } = answering("n");
    await approval.handler(
      {
        ...request,
        toolName: "write_file",
        input: { path: "a.txt", content: "SOURCE-JSON" },
        summary: "write_file(a.txt)",
        change: { path: "a.txt", startLine: 1, before: "old", after: "new" },
      },
      context,
    );

    expect(io.stderr()).toContain("- old");
    expect(io.stderr()).toContain("+ new");
    expect(io.stderr()).not.toContain("SOURCE-JSON");
    approval.close();
  });

  /** Every human handler is written this way, and has to keep compiling. */
  test("a one-argument handler still satisfies the type", async () => {
    const oneArgument: ApprovalHandler = async (only: ApprovalRequest) =>
      only.toolName === "bash" ? "approved" : "denied";

    expect(await oneArgument(request, context)).toBe("approved");
  });
});

/**
 * The launch-time half of the permission mode.
 *
 * Small enough to look obvious and load-bearing enough to be worth pinning: it
 * is the only place deciding that a keystroke can never arrive at `yolo`, and
 * the only place folding `classifier.enabled` into the mode so the status bar
 * cannot say `ask` while a model answers.
 */
describe("which modes a process can reach", () => {
  const configured = (permissions: Record<string, unknown> = {}): Config =>
    configSchema.parse({ permissions }) as Config;

  test("a plain chat starts in ask and can reach auto, never yolo", () => {
    const modes = approvalModes(configured(), { yolo: false, auto: false, switchable: true });

    expect(modes.initial).toBe("ask");
    expect(modes.reachable).toEqual(["ask", "auto"]);
  });

  test("the flag is what puts yolo in the set, not just what starts there", () => {
    const modes = approvalModes(configured(), { yolo: true, auto: false, switchable: true });

    expect(modes.initial).toBe("yolo");
    // Leaving yolo has to be possible, and so does coming back: the deliberate
    // decision was made at the command line and returning to it is not a new
    // one.
    expect(modes.reachable).toEqual(["ask", "auto", "yolo"]);
  });

  test("a classifier switched on in the file starts the session in auto", () => {
    const modes = approvalModes(configured({ classifier: { enabled: true } }), {
      yolo: false,
      auto: false,
      switchable: true,
    });

    expect(modes.initial).toBe("auto");
  });

  test("a file that already says yolo leaves nothing to cycle to", () => {
    const modes = approvalModes(configured({ mode: "yolo" }), {
      yolo: false,
      auto: false,
      switchable: true,
    });

    expect(modes.initial).toBe("yolo");
    expect(modes.reachable).toEqual(["yolo"]);
  });

  /** `deny` is a policy setting, not a mode the keyboard knows about. */
  test("a file that says deny still starts at ask, and the policy does the refusing", () => {
    const modes = approvalModes(configured({ mode: "deny" }), {
      yolo: false,
      auto: false,
      switchable: true,
    });

    expect(modes.initial).toBe("ask");
    expect(modes.reachable).not.toContain("yolo");
  });

  test("a command with no keyboard reaches exactly the mode it was given", () => {
    const modes = approvalModes(configured(), { yolo: false, auto: true, switchable: false });

    expect(modes).toEqual({ initial: "auto", reachable: ["auto"] });
  });
});
