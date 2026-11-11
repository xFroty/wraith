import { describe, expect, test } from "bun:test";
import {
  OSC52_MAX_BYTES,
  copyRoute,
  createClipboard,
  nativeTools,
  osc52,
  processRunner,
  type ClipboardEnvironment,
  type ClipboardRunner,
} from "../src/clipboard";

/**
 * The clipboard, with the child processes and the terminal replaced.
 *
 * Every rule in `clipboard.ts` comes from somebody else's bug, and each has a
 * test here that would have caught it: one write per copy (claude-code#87205),
 * UTF-8 in OSC 52 (claude-code#66098), and a fallback that happens rather than
 * a native tool that fails in silence.
 */

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

interface Recorded extends ClipboardRunner {
  runs: { command: string; args: readonly string[]; input: string }[];
  written: string[];
}

/**
 * Every command succeeds unless it is named in `failing`. A read answers from
 * `printed`, keyed by the command and its first argument; a missing key exits 1.
 */
function recorder(failing: readonly string[] = [], printed: Record<string, string | Buffer | "ENOENT"> = {}): Recorded {
  const runs: Recorded["runs"] = [];
  const written: string[] = [];
  return {
    runs,
    written,
    run: async (command, args, input) => {
      runs.push({ command, args, input });
      if (failing.includes(command)) throw new Error(`${command} failed`);
    },
    write: (sequence) => void written.push(sequence),
    read: async (command, args) => {
      runs.push({ command, args, input: "" });
      const answer = printed[`${command} ${args[0] ?? ""}`] ?? printed[command];
      if (answer === "ENOENT") throw Object.assign(new Error(`${command}: not found`), { code: "ENOENT" });
      if (answer === undefined) throw new Error(`${command} exited with 1`);
      return Buffer.from(answer);
    },
  };
}

function environment(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {},
  wsl = false,
): ClipboardEnvironment {
  return { platform, env, wsl };
}

/** The text an OSC 52 sequence carries, decoded as a terminal would. */
function payload(sequence: string): string {
  const match = new RegExp(`52;c;([A-Za-z0-9+/=]+)${BEL}`).exec(sequence);
  if (match?.[1] === undefined) throw new Error(`not an OSC 52 sequence: ${JSON.stringify(sequence)}`);
  return Buffer.from(match[1], "base64").toString("utf8");
}

describe("OSC 52", () => {
  test("carries UTF-8, so Polish survives the trip", () => {
    const text = "zażółć gęślą jaźń";
    expect(payload(osc52(text))).toBe(text);
  });

  test("inside tmux it is wrapped for passthrough, every ESC doubled", () => {
    const wrapped = osc52("hi", true);
    expect(wrapped.startsWith(`${ESC}Ptmux;${ESC}${ESC}]52;c;`)).toBe(true);
    expect(wrapped.endsWith(`${ESC}\\`)).toBe(true);
    expect(payload(wrapped)).toBe("hi");
  });

  test("refuses what a terminal might choke on", () => {
    expect(() => osc52("x".repeat(OSC52_MAX_BYTES + 1))).toThrow("OSC 52");
  });
});

describe("the route", () => {
  test("tmux first, then ssh, then the machine itself", () => {
    expect(copyRoute(environment("linux", { TMUX: "/tmp/t,1,0", SSH_TTY: "/dev/pts/1" }))).toBe("tmux");
    expect(copyRoute(environment("linux", { SSH_CONNECTION: "1 2 3 4" }))).toBe("ssh");
    expect(copyRoute(environment("win32"))).toBe("local");
  });

  test("the native tools, per platform", () => {
    expect(nativeTools(environment("win32")).map((tool) => tool.via)).toEqual(["PowerShell"]);
    expect(nativeTools(environment("linux", {}, true)).map((tool) => tool.via)).toEqual(["PowerShell"]);
    expect(nativeTools(environment("darwin")).map((tool) => tool.via)).toEqual(["pbcopy"]);
    expect(nativeTools(environment("linux", { WAYLAND_DISPLAY: "wayland-0" })).map((tool) => tool.via)).toEqual([
      "wl-copy",
    ]);
    expect(nativeTools(environment("linux", { DISPLAY: ":0" })).map((tool) => tool.via)).toEqual([
      "xclip",
      "xsel",
    ]);
    expect(nativeTools(environment("linux"))).toEqual([]);
  });

  /** Without it PowerShell reads our UTF-8 through the console's code page. */
  test("PowerShell is told the input is UTF-8 before it reads it", () => {
    const [tool] = nativeTools(environment("win32"));
    const script = tool?.args.at(-1) ?? "";
    expect(script.indexOf("InputEncoding")).toBeGreaterThanOrEqual(0);
    expect(script.indexOf("InputEncoding")).toBeLessThan(script.indexOf("Set-Clipboard"));
  });
});

describe("one copy, one write", () => {
  /**
   * claude-code#87205: the terminal copied through OSC 52, PowerShell copied
   * again, and the clipboard came out empty on the far side of RDP.
   */
  test("locally the native tool writes and the terminal is left alone", async () => {
    const runner = recorder();
    const receipt = await createClipboard(environment("win32"), runner).copy("zażółć");

    expect(receipt).toEqual({ via: "PowerShell", confirmed: true });
    expect(runner.runs).toHaveLength(1);
    expect(runner.runs[0]?.input).toBe("zażółć");
    expect(runner.written).toEqual([]);
  });

  test("a failed tool hands over to the next, and the last one to the terminal", async () => {
    const runner = recorder(["xclip", "xsel"]);
    const receipt = await createClipboard(environment("linux", { DISPLAY: ":0" }), runner).copy("text");

    expect(runner.runs.map((run) => run.command)).toEqual(["xclip", "xsel"]);
    expect(receipt).toEqual({ via: "OSC 52", confirmed: false });
    expect(runner.written.map(payload)).toEqual(["text"]);
  });

  test("over ssh the terminal is the only clipboard there is", async () => {
    const runner = recorder();
    const receipt = await createClipboard(environment("linux", { SSH_TTY: "/dev/pts/1", DISPLAY: ":0" }), runner).copy(
      "remote",
    );

    expect(receipt).toEqual({ via: "OSC 52", confirmed: false });
    expect(runner.runs).toEqual([]);
    expect(runner.written.map(payload)).toEqual(["remote"]);
  });

  test("inside tmux its own buffer takes it, and passes it on itself", async () => {
    const runner = recorder();
    const receipt = await createClipboard(environment("darwin", { TMUX: "/tmp/t,1,0" }), runner).copy("in tmux");

    expect(runner.runs).toEqual([{ command: "tmux", args: ["load-buffer", "-w", "-"], input: "in tmux" }]);
    expect(runner.written).toEqual([]);
    expect(receipt.confirmed).toBe(false);
  });

  test("a tmux too old for -w gets the sequence through passthrough instead", async () => {
    const runner = recorder(["tmux"]);
    const receipt = await createClipboard(environment("linux", { TMUX: "/tmp/t,1,0" }), runner).copy("old tmux");

    expect(receipt.via).toBe("OSC 52 through tmux");
    expect(runner.written[0]?.startsWith(`${ESC}Ptmux;`)).toBe(true);
    expect(runner.written.map(payload)).toEqual(["old tmux"]);
  });
});

describe("reading an image", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  test("on Windows PowerShell prints it as base64, in a single-threaded apartment", async () => {
    const runner = recorder([], { "powershell.exe": png.toString("base64") });
    const read = await createClipboard(environment("win32"), runner).readImage();

    expect(read).toEqual({ kind: "image", bytes: png });
    expect(runner.runs[0]?.args).toContain("-STA");
  });

  test("on Windows a clipboard without an image prints nothing", async () => {
    const read = await createClipboard(environment("win32"), recorder([], { "powershell.exe": "\r\n" })).readImage();
    expect(read).toEqual({ kind: "empty" });
  });

  test("on macOS osascript's hex is turned back into bytes", async () => {
    const runner = recorder([], { osascript: `«data PNGf${png.toString("hex").toUpperCase()}»\n` });
    expect(await createClipboard(environment("darwin"), runner).readImage()).toEqual({ kind: "image", bytes: png });
  });

  test("on macOS a clipboard of text makes osascript fail, which is no image", async () => {
    expect(await createClipboard(environment("darwin"), recorder()).readImage()).toEqual({ kind: "empty" });
  });

  test("under Wayland it asks for the types first and reads only a PNG", async () => {
    const wayland = environment("linux", { WAYLAND_DISPLAY: "wayland-0" });
    const withImage = recorder([], { "wl-paste --list-types": "text/plain\nimage/png\n", "wl-paste --type": png });
    expect(await createClipboard(wayland, withImage).readImage()).toEqual({ kind: "image", bytes: png });

    const withText = recorder([], { "wl-paste --list-types": "text/plain\n" });
    expect(await createClipboard(wayland, withText).readImage()).toEqual({ kind: "empty" });
    expect(withText.runs).toHaveLength(1);
  });

  test("a tool that is not installed is said by name, not taken for an empty clipboard", async () => {
    const read = await createClipboard(environment("linux", { DISPLAY: ":0" }), recorder([], { xclip: "ENOENT" })).readImage();
    expect(read).toEqual({ kind: "unavailable", reason: "install xclip to paste images" });
  });

  test("over ssh it does not pretend to reach the clipboard", async () => {
    const runner = recorder();
    const read = await createClipboard(environment("linux", { SSH_TTY: "/dev/pts/1", DISPLAY: ":0" }), runner).readImage();
    expect(read.kind).toBe("unavailable");
    expect(runner.runs).toEqual([]);
  });
});

/**
 * The real runner, against a real child: the one part a fake cannot stand in
 * for is how a process ends.
 */
describe("running a native tool", () => {
  const runner = processRunner({ write: () => true } as unknown as NodeJS.WriteStream);

  test("a tool that reads its input and exits cleanly succeeds", async () => {
    await runner.run(
      process.execPath,
      ["-e", "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>process.exit(s==='zażółć'?0:7))"],
      "zażółć",
    );
  });

  test("a non-zero exit is a failure, so the next route gets its turn", async () => {
    await expect(runner.run(process.execPath, ["-e", "process.exit(3)"], "")).rejects.toThrow("exited with 3");
  });

  test("a tool that is not installed is a failure, not a crash", async () => {
    await expect(runner.run("wraith-no-such-clipboard-tool", [], "x")).rejects.toThrow();
  });

  test("a read hands back everything the tool printed", async () => {
    const printed = await runner.read(process.execPath, ["-e", "process.stdout.write('x'.repeat(200000))"]);
    expect(printed.length).toBe(200_000);
  });

  test("a read of a tool that is not installed says ENOENT", async () => {
    const error = await runner.read("wraith-no-such-clipboard-tool", []).catch((thrown: unknown) => thrown);
    expect((error as { code?: unknown }).code).toBe("ENOENT");
  });
});
