/**
 * Driving the CLI from another program.
 *
 * `wraith run --json` writes one `AgentEvent` per line, which is the supported
 * way to build on the agent without linking against it: your process spawns
 * ours, reads NDJSON, and decides what to do. The same contract carries the SSE
 * stream of the HTTP server later, so nothing learned here goes to waste.
 *
 * This file is compiled by `tsc --noEmit` together with the rest of the repo,
 * so it cannot drift away from the API without the build saying so.
 *
 * Run it with:  bun run examples/cli-stream.ts "list the files in src"
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { AgentEvent } from "@wraith-ai/core";

interface RunSummary {
  sessionId: string | undefined;
  text: string;
  toolsUsed: string[];
  exitCode: number;
}

/**
 * One prompt, one process, one summary.
 *
 * `sessionId` is the thing to keep: pass it back as `--session <id>` and the
 * next call continues this conversation instead of starting a new one. It is
 * only ever announced once, on `run-start`.
 */
export async function runAgent(prompt: string, sessionId?: string): Promise<RunSummary> {
  const args = ["run", prompt, "--json"];
  if (sessionId !== undefined) args.push("--session", sessionId);

  const child = spawn("wraith", args, { stdio: ["ignore", "pipe", "inherit"] });

  const summary: RunSummary = { sessionId: undefined, text: "", toolsUsed: [], exitCode: 0 };
  const lines = createInterface({ input: child.stdout });

  for await (const line of lines) {
    if (line.trim() === "") continue;

    // Anything unparseable is somebody else's writing on our stdout, not an
    // event. Skipping beats crashing a pipeline over a stray line.
    let event: AgentEvent;
    try {
      event = JSON.parse(line) as AgentEvent;
    } catch {
      continue;
    }

    switch (event.type) {
      case "run-start":
        summary.sessionId = event.sessionId;
        break;
      case "text-delta":
        summary.text += event.text;
        break;
      case "tool-call":
        summary.toolsUsed.push(event.toolName);
        break;
      case "tool-error":
        // A refused or failed tool is not the end of the run: the model is told
        // and picks another route. Worth logging, never worth aborting on.
        process.stderr.write(`tool ${event.toolName}: ${event.error.code}\n`);
        break;
      // Required, and not a formality: new event types are additive, and a
      // consumer that throws on an unknown one breaks on an upgrade (§5.1).
      default:
        break;
    }
  }

  summary.exitCode = await new Promise<number>((resolve) => {
    child.on("close", (code) => resolve(code ?? 0));
  });

  return summary;
}

/**
 * Exit codes are part of the contract: `2` means the invocation or the
 * configuration is wrong and retrying will not help, `1` means the run failed
 * and might not next time, `130` means it was interrupted.
 */
export function shouldRetry(exitCode: number): boolean {
  return exitCode === 1;
}

if (import.meta.main) {
  const prompt = process.argv[2] ?? "say hello";
  const first = await runAgent(prompt);

  process.stdout.write(`${first.text}\n`);
  process.stdout.write(`session: ${first.sessionId ?? "(none)"}\n`);
  process.stdout.write(`tools: ${first.toolsUsed.join(", ") || "(none)"}\n`);

  // A follow-up turn in the same conversation is the same call plus an id.
  if (first.sessionId !== undefined) {
    const second = await runAgent("summarise what you just did in one line", first.sessionId);
    process.stdout.write(`\nfollow-up: ${second.text}\n`);
  }
}
