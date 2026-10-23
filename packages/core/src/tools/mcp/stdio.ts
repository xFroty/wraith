import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import { missingBinary } from "../bin";
import { JOB_CANNOT_START, jobRunner } from "../job";
import { planSpawn } from "./command";

/**
 * An MCP server as our child process: one JSON message per line on its stdin
 * and stdout, its stderr kept for the message when it fails.
 *
 * Ours rather than the SDK's for one reason: stopping. The SDK's kills the
 * process it started, and on Windows that is `cmd.exe` in front of `npx`,
 * with the server behind it left running. Here the server runs inside a job
 * object that closes with its helper, and the helper dies with this process.
 */

export interface ServerProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  /** The whole environment the server gets. */
  env: Record<string, string>;
  /** Where the job-object helper is kept on Windows. */
  jobDir?: string;
}

const STDERR_TAIL_CHARS = 4_000;

/** Long enough for a server to leave on its own once stdin closes. */
const QUIET_EXIT_MS = 300;

/** How long a process group gets after SIGTERM before SIGKILL. */
const GRACE_MS = 2_000;

const onWindows = process.platform === "win32";

export class ServerProcessTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;

  private child: ChildProcessWithoutNullStreams | undefined;
  private helper = false;
  private exited: Promise<void> = Promise.resolve();
  private readonly buffer = new ReadBuffer();
  private tail = "";
  private exitCode: number | null = null;
  private stopping = false;
  private told = false;

  constructor(private readonly options: ServerProcessOptions) {}

  async start(): Promise<void> {
    const plan = planSpawn(this.options.command, this.options.args, this.options.env);
    const runner = onWindows ? await jobRunner(this.options.jobDir) : undefined;
    const helper = runner?.mode === "on" ? runner.path : undefined;
    this.helper = helper !== undefined;

    const child =
      helper === undefined
        ? spawn(plan.file, plan.args, {
            cwd: this.options.cwd,
            env: this.options.env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            windowsVerbatimArguments: plan.verbatim,
            // A process-group leader, so one signal reaches what `npx` started.
            detached: !onWindows,
          })
        : spawn(helper, [String(process.pid), plan.commandLine], {
            cwd: this.options.cwd,
            env: this.options.env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
    this.child = child;
    this.exited = new Promise((resolve) => child.once("exit", () => resolve()));

    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (error: NodeJS.ErrnoException) =>
        reject(error.code === "ENOENT" ? missingBinary(this.options.command) : error),
      );
    });

    child.on("error", (error) => this.onerror?.(error));
    child.stdin.on("error", (error) => this.onerror?.(error));
    child.stdout.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      this.drain();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.tail = (this.tail + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
    });
    child.on("exit", (code) => {
      this.exitCode = code;
      this.tell();
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (stdin === undefined || stdin.destroyed) {
        reject(new Error("The server's process is not running."));
        return;
      }
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once("drain", resolve);
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!this.stopping && child !== undefined) {
      this.stopping = true;
      // Most servers leave when their input ends. What they started may not,
      // so the rest of the tree is stopped either way.
      child.stdin.end();
      await Promise.race([this.exited, delay(QUIET_EXIT_MS)]);
      stopTree(child, this.helper);
      await Promise.race([this.exited, delay(GRACE_MS + 500)]);
    }
    this.stopping = true;
    this.tell();
  }

  /** Why the server is gone, as far as its process can say. */
  failure(): Error | undefined {
    const said = JOB_CANNOT_START.exec(this.tail.trim());
    if (this.helper && this.exitCode === 127 && said !== null) {
      return said[1] === "2" || said[1] === "3"
        ? missingBinary(this.options.command)
        : new Error(`Could not start "${this.options.command}" (Windows error ${String(said[1])}).`);
    }
    if (this.exitCode === null && !this.stopping) return undefined;
    const tail = this.tail.trim();
    const code = this.exitCode === null ? "" : ` with code ${String(this.exitCode)}`;
    return new Error(`The server exited${code}.${tail === "" ? "" : `\n${tail}`}`);
  }

  /** The end of what the server wrote to stderr. */
  stderrTail(): string {
    return this.tail.trim();
  }

  private drain(): void {
    for (;;) {
      let message: JSONRPCMessage | null;
      try {
        message = this.buffer.readMessage();
      } catch (error) {
        // A server that logs to stdout: the line is lost, the connection is not.
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      if (message === null) return;
      this.onmessage?.(message);
    }
  }

  /** Once, whichever way the connection ends. */
  private tell(): void {
    if (this.told) return;
    this.told = true;
    this.onclose?.();
  }
}

function stopTree(child: ChildProcessWithoutNullStreams, helper: boolean): void {
  const pid = child.pid;
  if (pid === undefined) return;
  const running = child.exitCode === null && child.signalCode === null;
  // The job closes with its helper and takes everything in it.
  if (helper) {
    if (running) child.kill();
    return;
  }
  if (onWindows) {
    // A PID that has exited may already be someone else's.
    if (!running) return;
    spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () =>
      child.kill(),
    );
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    child.kill();
    return;
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* it went quietly */
    }
  }, GRACE_MS).unref();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
