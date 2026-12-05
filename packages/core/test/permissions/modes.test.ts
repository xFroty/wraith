import { describe, expect, test } from "bun:test";
import { configSchema, type Config } from "../../src/config/schema";
import { approvalModes } from "../../src/permissions/modes";

/**
 * The launch-time half of the permission mode.
 *
 * Small enough to look obvious and load-bearing enough to be worth pinning: it
 * is the only place deciding that a keystroke can never arrive at `yolo`, and
 * the only place folding `classifier.enabled` into the mode so a status bar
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
