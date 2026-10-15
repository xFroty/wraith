import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A process tree that dies with one kill, on Windows. `taskkill /t` follows
 * parent PIDs, and Git Bash's fork-and-exec breaks that chain, so `npm run dev`
 * outlived its stop. A job object holds every descendant; Node cannot make one,
 * so a C# helper does, compiled once by the compiler Windows ships with.
 */

export type JobRunnerStatus = { mode: "on"; path: string } | { mode: "off"; reason: string };

/**
 * What the helper says when the command never started, with exit code 127.
 * Not an exit code alone: a runtime may keep only its low 8 bits.
 */
export const JOB_CANNOT_START = /^job-run: cannot start: error (\d+)\n?$/;

// Takes the host's PID and the quoted command line. Leaving closes the job, so
// whatever the command left running dies with it, and so does all of it when the host does.
const SOURCE = String.raw`using System;
using System.Runtime.InteropServices;
using System.Text;

static class JobRun {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    struct BASIC_LIMITS {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)]
    struct EXTENDED_LIMITS {
        public BASIC_LIMITS Basic; public IO_COUNTERS Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref EXTENDED_LIMITS info, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string app, StringBuilder commandLine, IntPtr pa, IntPtr ta, bool inherit,
        uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);

    const uint KILL_ON_JOB_CLOSE = 0x2000, CREATE_SUSPENDED = 0x4, CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    const uint SYNCHRONIZE = 0x00100000, INFINITE = 0xFFFFFFFF;

    static bool Start(string line, uint flags, ref STARTUPINFO si, out PROCESS_INFORMATION pi) {
        return CreateProcess(null, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref si, out pi);
    }

    static int CannotStart(int error) {
        Console.Error.Write("job-run: cannot start: error " + error + "\n");
        return 127;
    }

    static int Main(string[] args) {
        if (args.Length != 2) return CannotStart(87);
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        EXTENDED_LIMITS limits = new EXTENDED_LIMITS();
        limits.Basic.LimitFlags = KILL_ON_JOB_CLOSE;
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits))) {
            return CannotStart(Marshal.GetLastWin32Error());
        }

        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(si);
        si.dwFlags = 0x100;
        si.hStdInput = GetStdHandle(-10); si.hStdOutput = GetStdHandle(-11); si.hStdError = GetStdHandle(-12);
        PROCESS_INFORMATION pi;
        // Out of the runtime's own job where it allows that; nested inside it where it does not.
        if (!Start(args[1], CREATE_SUSPENDED | CREATE_BREAKAWAY_FROM_JOB, ref si, out pi)
            && (Marshal.GetLastWin32Error() != 5 || !Start(args[1], CREATE_SUSPENDED, ref si, out pi))) {
            return CannotStart(Marshal.GetLastWin32Error());
        }
        if (!AssignProcessToJobObject(job, pi.hProcess)) {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(pi.hProcess, 1);
            return CannotStart(error);
        }
        ResumeThread(pi.hThread);

        IntPtr host = OpenProcess(SYNCHRONIZE, false, int.Parse(args[0]));
        IntPtr[] waits = host == IntPtr.Zero ? new IntPtr[] { pi.hProcess } : new IntPtr[] { pi.hProcess, host };
        if (WaitForMultipleObjects((uint)waits.Length, waits, false, INFINITE) != 0) return 1;
        uint code;
        GetExitCodeProcess(pi.hProcess, out code);
        return (int)code;
    }
}
`;

const NAME = `job-run-${createHash("sha256").update(SOURCE).digest("hex").slice(0, 12)}`;

/** Quoted the way libuv quotes, so a command arrives exactly as it would without the helper. */
export function quoteWindowsArg(arg: string): string {
  if (arg === "") return '""';
  if (!/[ \t"]/.test(arg)) return arg;
  let quoted = '"';
  let slashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    // Backslashes count only in front of a quote: doubled there, the quote escaped.
    quoted += char === '"' ? `${"\\".repeat(slashes * 2 + 1)}"` : `${"\\".repeat(slashes)}${char}`;
    slashes = 0;
  }
  return `${quoted}${"\\".repeat(slashes * 2)}"`;
}

export function windowsCommandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map(quoteWindowsArg).join(" ");
}

export interface JobRunnerDeps {
  platform: string;
  /** The C# compiler that ships with Windows, or nothing where there is none. */
  findCompiler: () => Promise<string | undefined>;
  /** Compiles `source` into `out`; the compiler's complaint when it fails. */
  compile: (compiler: string, source: string, out: string) => Promise<string | undefined>;
  /** Runs one command through the helper; false when it cannot run at all. */
  probe: (helper: string) => Promise<boolean>;
}

function exec(command: string, args: readonly string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", () => resolve({ code: null, output }));
    child.on("close", (code) => resolve({ code, output }));
  });
}

const NET_FRAMEWORK_KEY = "HKLM\\SOFTWARE\\Microsoft\\.NETFramework";

/** Asked of the registry rather than of `SystemRoot`: the core reads no environment. */
async function findCompiler(): Promise<string | undefined> {
  const { output } = await exec("reg", ["query", NET_FRAMEWORK_KEY, "/v", "InstallRoot"]);
  const root = /InstallRoot\s+REG_SZ\s+(.+)/.exec(output)?.[1]?.trim();
  if (root === undefined) return undefined;
  const compiler = join(root, "v4.0.30319", "csc.exe");
  return existsSync(compiler) ? compiler : undefined;
}

async function compile(compiler: string, source: string, out: string): Promise<string | undefined> {
  const file = `${out}.cs`;
  writeFileSync(file, source);
  try {
    const { code, output } = await exec(compiler, ["/nologo", "/optimize", `/out:${out}`, file]);
    return code === 0 ? undefined : output.trim().split("\n")[0] ?? `exit ${String(code)}`;
  } finally {
    rmSync(file, { force: true });
  }
}

/** One run through the helper: a file a policy or a scanner blocks fails here, not in a tool call. */
async function probe(helper: string): Promise<boolean> {
  const line = windowsCommandLine("reg", ["query", NET_FRAMEWORK_KEY, "/v", "InstallRoot"]);
  const { code } = await exec(helper, [String(process.pid), line]);
  return code === 0;
}

const defaultDeps: JobRunnerDeps = { platform: process.platform, findCompiler, compile, probe };

const runners = new Map<string, Promise<JobRunnerStatus>>();

/**
 * The helper, or why there is none. Compiled into `bin/` under `cacheDir` once,
 * then looked up once per process; absent `cacheDir`, a directory in temp.
 */
export function jobRunner(cacheDir?: string, deps: JobRunnerDeps = defaultDeps): Promise<JobRunnerStatus> {
  const dir = cacheDir === undefined ? join(tmpdir(), "job-run") : join(cacheDir, "bin");
  if (deps !== defaultDeps) return prepare(dir, deps).catch(asOff);
  let runner = runners.get(dir);
  if (runner === undefined) {
    runner = prepare(dir, deps).catch(asOff);
    runners.set(dir, runner);
  }
  return runner;
}

function asOff(error: unknown): JobRunnerStatus {
  return { mode: "off", reason: error instanceof Error ? error.message : String(error) };
}

async function prepare(dir: string, deps: JobRunnerDeps): Promise<JobRunnerStatus> {
  if (deps.platform !== "win32") return { mode: "off", reason: "only Windows needs it" };

  const helper = join(dir, `${NAME}.exe`);
  if (!existsSync(helper)) {
    const compiler = await deps.findCompiler();
    if (compiler === undefined) return { mode: "off", reason: "no C# compiler (.NET Framework 4) on this machine" };

    mkdirSync(dir, { recursive: true });
    // Built aside and moved into place: a second process must not run a half-written file.
    const aside = join(dir, `${NAME}-${String(process.pid)}.exe`);
    const failed = await deps.compile(compiler, SOURCE, aside);
    if (failed !== undefined) return { mode: "off", reason: `the C# compiler failed: ${failed}` };
    try {
      renameSync(aside, helper);
    } catch {
      // Another process got there first, with the same source.
      rmSync(aside, { force: true });
    }
    for (const old of readdirSync(dir)) {
      // Other versions only: a name with ours in it may be another process's build in progress.
      if (!old.startsWith("job-run-") || old.startsWith(NAME)) continue;
      try {
        rmSync(join(dir, old));
      } catch {
        // Still running somewhere; the next version's build tries again.
      }
    }
  }

  if (!(await deps.probe(helper))) {
    return { mode: "off", reason: `${helper} does not run here (blocked by a policy or a scanner?)` };
  }
  return { mode: "on", path: helper };
}

export function describeJobRunner(status: JobRunnerStatus): string {
  return status.mode === "on"
    ? `job object (${status.path})`
    : `taskkill only — ${status.reason}; a stopped command may leave processes behind`;
}
