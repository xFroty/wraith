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

export function runProcess(options: RunProcessOptions): Promise<ProcessResult> {
  const started = Date.now();

  return new Promise((resolve, reject) => {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      shell: options.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    };
    if (options.signal !== undefined) spawnOptions.signal = options.signal;

    const child = spawn(options.command, [...(options.args ?? [])], spawnOptions);

    const stdout = new OutputBuffer(options.maxOutputBytes);
    const stderr = new OutputBuffer(options.maxOutputBytes);
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

    child.on("error", (error: Error & { code?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? missingBinary(options.command, options.install) : error);
    });

    child.on("close", (code) => {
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
