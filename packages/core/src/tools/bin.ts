import { Buffer } from "node:buffer";
import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { AgentError } from "../errors";
import { JOB_CANNOT_START, jobRunner, windowsCommandLine } from "./job";

/**
 * Runs an external program with a timeout and a cap on the output it keeps.
 *
 * The binary is found by name, through PATH, which the OS resolves. Uses
 * `node:child_process`, not `Bun.spawn`. A missing binary (ENOENT) becomes a
 * readable error. Only the config loader may read `process.env`.
 *
 * Stopping kills the whole process family, not only the spawned process:
 * killing a parent alone leaves its children running.
 */

export interface RunProcessOptions {
  command: string;
  args?: readonly string[];
  cwd: string;
  signal?: AbortSignal;
  /** Absent: no timer, and only `signal` stops the process. */
  timeoutMs?: number;
  maxOutputBytes: number;
  /** Run through the platform shell. Only the `bash` tool wants this. */
  shell?: boolean;
  /** Named in the error when the program is missing. */
  install?: string;
  /**
   * Which end of an over-long stream comes back: `head` unless told, and `tail`
   * for a shell, where the error is at the end.
   */
  keep?: "head" | "tail";
  /**
   * Receives all output, from the first byte, both streams in arrival order,
   * once either passes `maxOutputBytes`. Output that fits is never passed.
   */
  overflow?: { write(chunk: Buffer): void };
  /** Every chunk of both streams as it arrives, from the first byte. */
  onOutput?: (chunk: Buffer) => void;
  /**
   * On Windows, run inside a job object, so a stop takes everything the command
   * started. For a shell; `dir` is where the helper is kept.
   */
  contain?: { dir?: string };
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** True when either stream hit `maxOutputBytes` and was cut short. */
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/** How long a process group gets to go quietly before SIGKILL. */
const GRACE_MS = 2_000;

/** How long output already on its way may take to arrive after `exit`. */
const FLUSH_MS = 100;

const onWindows = process.platform === "win32";

/** How to stop each process still running, for a host that is leaving. */
const running = new Set<(wait?: boolean) => void>();

/**
 * Stops every process `runProcess` started that has not finished.
 *
 * For a host about to exit without cancelling first. On Windows a child does
 * not end with its parent, and a kill still on its way when the host exits
 * never lands, so this one waits for it.
 */
export function stopRunningProcesses(): void {
  for (const stop of running) stop(true);
  running.clear();
}

export function runProcess(options: RunProcessOptions): Promise<ProcessResult> {
  if (!onWindows || options.contain === undefined || options.shell === true) return start(options);
  return jobRunner(options.contain.dir).then((runner) =>
    start(options, runner.mode === "on" ? runner.path : undefined),
  );
}

function start(options: RunProcessOptions, helper?: string): Promise<ProcessResult> {
  const started = Date.now();

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) {
      reject(cancelled(options.command));
      return;
    }

    // No `signal` here: the runtime would register its own abort handler first
    // and kill only the direct child, so `taskkill /t` would find no tree.
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      shell: options.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // Makes the child a process-group leader, so one signal reaches whatever
      // it started. Not on Windows, where it would open a console window;
      // `taskkill /t` walks the tree there.
      detached: !onWindows,
    };

    const child =
      helper === undefined
        ? spawn(options.command, [...(options.args ?? [])], spawnOptions)
        : spawn(helper, [String(process.pid), windowsCommandLine(options.command, options.args ?? [])], spawnOptions);

    const stdout = new OutputBuffer(options.maxOutputBytes, options.keep ?? "head");
    const stderr = new OutputBuffer(options.maxOutputBytes, options.keep ?? "head");
    let timedOut = false;
    let aborted = false;
    let settled = false;

    // One way to stop, reached from both roads: the timeout below and the
    // caller's signal.
    const stop = (wait = false): void => {
      const pid = child.pid;
      if (pid === undefined) return;

      // The helper alone: its job closes with it and takes the rest.
      if (helper !== undefined) {
        child.kill();
        return;
      }
      if (onWindows && wait) {
        spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
        return;
      }
      if (onWindows) {
        // Present since XP. A failure here leaves the tree alive, which is
        // where we started, so it is not worth failing the call over.
        spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
          stdio: "ignore",
          windowsHide: true,
        }).on("error", () => child.kill());
        return;
      }

      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        // ESRCH: the group is already gone. Anything else — a runtime without
        // group signals — still has the single-process kill as a floor.
        child.kill();
        return;
      }

      const hard = setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* it went quietly */
        }
      }, GRACE_MS);
      hard.unref();
    };

    const onAbort = (): void => {
      aborted = true;
      stop();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    running.add(stop);
    // A signal outlives the call — the run's lasts the whole turn — and a late
    // abort would `taskkill` a PID the system may have handed to someone else.
    const detach = (): void => {
      options.signal?.removeEventListener("abort", onAbort);
      running.delete(stop);
    };

    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            stop();
          }, options.timeoutMs);

    // Held back until a stream overflows: at most the two limits, and the only
    // way the saved copy can start at the first byte.
    let held: Buffer[] | undefined = [];
    const take = (buffer: OutputBuffer, chunk: Buffer): void => {
      options.onOutput?.(chunk);
      buffer.push(chunk);
      const overflow = options.overflow;
      if (overflow === undefined) return;

      if (held === undefined) {
        overflow.write(chunk);
        return;
      }
      held.push(chunk);
      if (!buffer.truncated) return;
      for (const earlier of held) overflow.write(earlier);
      held = undefined;
    };

    child.stdout?.on("data", (chunk: Buffer) => take(stdout, chunk));
    child.stderr?.on("data", (chunk: Buffer) => take(stderr, chunk));

    child.on("error", (error: Error & { code?: string }) => {
      detach();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? missingBinary(options.command, options.install) : error);
    });

    const finish = (code: number | null): void => {
      detach();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (aborted) {
        reject(cancelled(options.command));
        return;
      }
      const notStarted = helper === undefined ? undefined : startFailure(code, stderr.text());
      if (notStarted !== undefined) {
        // What a plain spawn would have said: ENOENT reads the same either way.
        reject(
          notStarted === 2 || notStarted === 3
            ? missingBinary(options.command, options.install)
            : new AgentError("tool/failed", `Could not start "${options.command}" (Windows error ${String(notStarted)}).`, {
                details: { command: options.command },
              }),
        );
        return;
      }
      resolve({
        code,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: stdout.truncated || stderr.truncated,
        timedOut,
        durationMs: Date.now() - started,
      });
    };

    child.on("close", finish);

    /**
     * The process ending settles the call, not `close`, which waits for every
     * inheritor of the pipes, possibly processes we cannot reach. A short
     * window lets output already on its way arrive.
     */
    child.on("exit", (code) => {
      detach();
      const flush = setTimeout(() => finish(code), FLUSH_MS);
      flush.unref();
    });
  });
}

/** The Win32 error the helper met starting the command, when the command never ran. */
function startFailure(code: number | null, stderr: string): number | undefined {
  const said = code === 127 ? JOB_CANNOT_START.exec(stderr)?.[1] : undefined;
  return said === undefined ? undefined : Number(said);
}

function cancelled(command: string): AgentError {
  return new AgentError("run/aborted", "The command was cancelled.", {
    details: { command },
  });
}

export function missingBinary(name: string, install?: string): AgentError {
  const hint = install === undefined ? "" : ` ${install}`;
  return new AgentError(
    "tool/missing-binary",
    `Could not find "${name}" on PATH.${hint}`,
    { details: { binary: name } },
  );
}

/** A partial first line shorter than this is dropped, so the tail starts on a line. */
const PARTIAL_LINE_BYTES = 2_000;

/** Keeps at most a fixed number of bytes, from one end, and remembers that it dropped some. */
class OutputBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(
    private readonly limit: number,
    private readonly keep: "head" | "tail",
  ) {}

  push(chunk: Buffer): void {
    if (this.keep === "tail") {
      this.pushTail(chunk);
      return;
    }

    const room = this.limit - this.size;
    if (room <= 0) {
      this.truncated = true;
      return;
    }
    if (chunk.length > room) {
      this.chunks.push(chunk.subarray(0, room));
      this.size = this.limit;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
  }

  /** The last byte thrown away, which says whether what is left starts on a line. */
  private dropped: number | undefined;

  /** Whole chunks go as soon as the rest still fills the limit; the exact cut waits for `text()`. */
  private pushTail(chunk: Buffer): void {
    // One chunk bigger than the limit is only ever worth its own end.
    const from = Math.max(0, chunk.length - this.limit);
    if (from > 0) {
      this.dropped = chunk[from - 1];
      this.truncated = true;
    }

    this.chunks.push(chunk.subarray(from));
    this.size += chunk.length - from;
    if (this.size > this.limit) this.truncated = true;

    for (;;) {
      const first = this.chunks[0];
      if (first === undefined || this.chunks.length === 1 || this.size - first.length < this.limit) break;
      this.chunks.shift();
      this.size -= first.length;
      this.dropped = first[first.length - 1];
    }
  }

  text(): string {
    const all = Buffer.concat(this.chunks);
    if (this.keep === "head" || !this.truncated) return all.toString("utf8");

    // Wherever the kept part begins — here or at a dropped chunk — it is a cut.
    const cut = Math.max(0, all.length - this.limit);
    let start = cut;
    // It may land inside a character, whose leftover bytes would read as U+FFFD.
    while (start < all.length && ((all[start] ?? 0) & 0xc0) === 0x80) start += 1;

    // And inside a line: half a line reads as a different one, so a short
    // partial line is dropped. A long one is all there is to show.
    const before = start > cut ? undefined : cut > 0 ? all[cut - 1] : this.dropped;
    if (before !== 0x0a) {
      const newline = all.indexOf(0x0a, start);
      if (newline !== -1 && newline - start < PARTIAL_LINE_BYTES && newline + 1 < all.length) {
        start = newline + 1;
      }
    }
    return all.subarray(start).toString("utf8");
  }
}
