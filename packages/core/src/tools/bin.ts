import { Buffer } from "node:buffer";
import { spawn, type SpawnOptions } from "node:child_process";
import { AgentError } from "../errors";

/**
 * Running an external program, with the two limits every such call needs:
 * a timeout and a cap on how much output we are willing to keep.
 *
 * Locating the binary is left to the operating system — we spawn by name and
 * let PATH resolve it. Reading PATH ourselves would mean reading `process.env`,
 * which only the config loader may do (§4), and would reimplement a lookup the
 * OS already does correctly on both platforms. A missing binary comes back as
 * ENOENT and is turned into a readable error here; the bundled-copy step of
 * §7.1 slots in at that same point in M6.
 *
 * `node:child_process`, not `Bun.spawn` — §1.7. Bun runs it natively anyway.
 *
 * **Stopping means the whole family, not the process we spawned.** `bash -c`
 * starts its own children, and killing a parent leaves them running — Node's
 * own docs carry that as an example. Measured here before the fix: `sleep 10`
 * with a 500 ms timeout came back after 10 090 ms, because the promise settles
 * on `close`, and `close` waits for the last holder of the inherited pipe.
 */

export interface RunProcessOptions {
  command: string;
  args?: readonly string[];
  cwd: string;
  signal?: AbortSignal;
  timeoutMs: number;
  maxOutputBytes: number;
  /** Run through the platform shell. Only the `bash` tool wants this. */
  shell?: boolean;
  /** Named in the error when the program is missing. */
  install?: string;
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

export function runProcess(options: RunProcessOptions): Promise<ProcessResult> {
  const started = Date.now();

  return new Promise((resolve, reject) => {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      shell: options.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // Makes the child a process-group leader, so one signal reaches whatever
      // it started. Not on Windows, where it would open a console window and
      // where there are no groups anyway — `taskkill /t` does that job.
      detached: !onWindows,
    };
    if (options.signal !== undefined) spawnOptions.signal = options.signal;

    const child = spawn(options.command, [...(options.args ?? [])], spawnOptions);

    const stdout = new OutputBuffer(options.maxOutputBytes);
    const stderr = new OutputBuffer(options.maxOutputBytes);
    let timedOut = false;
    let settled = false;

    // One way to stop, reached from both roads: the timeout below and the
    // caller's signal. Node's own abort handling kills the direct child, which
    // is what leaves the grandchildren behind.
    const stop = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;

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

    options.signal?.addEventListener("abort", stop, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

    child.on("error", (error: Error & { code?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? missingBinary(options.command, options.install) : error);
    });

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
     * `exit` says the process is gone; `close` waits for every inheritor of its
     * pipes to let go, and those are exactly the processes we may not be able
     * to reach. Measured: a killed tree reached `exit` at 655 ms and `close`
     * never. So the process ending settles the call, with a short window for
     * output already in flight.
     */
    child.on("exit", (code) => {
      const flush = setTimeout(() => finish(code), FLUSH_MS);
      flush.unref();
    });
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

/** Keeps at most a fixed number of bytes and remembers that it dropped some. */
class OutputBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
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

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}
