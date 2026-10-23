/**
 * The fake MCP server as a process, speaking over stdin and stdout.
 *
 *   --child <file>   starts a long-lived child first and writes its PID to <file>,
 *                    the way `npx` leaves the real server behind it
 *   --die <text>     writes <text> to stderr and exits 1 without answering
 *   --noise          writes a line that is not JSON to stdout first
 */

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fakeServer } from "./fake-server";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

const die = option("--die");
if (die !== undefined) {
  process.stderr.write(`${die}\n`);
  process.exit(1);
}

const pidFile = option("--child");
if (pidFile !== undefined) {
  // It has to outlive this process the way the server behind `npx` outlives
  // `npx`. On Windows Bun takes its children with it unless they are detached;
  // elsewhere detaching would move it out of the process group being tested.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    detached: process.platform === "win32",
  });
  child.unref();
  writeFileSync(pidFile, String(child.pid));
}

if (args.includes("--noise")) process.stdout.write("starting up, not JSON\n");

const server = fakeServer(
  () => [
    {
      name: "echo",
      description: "Say the text back.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      annotations: { readOnlyHint: true },
      answer: (input) => ({ content: [{ type: "text", text: `echo: ${String(input["text"])}` }] }),
    },
    {
      name: "env",
      description: "List the names of the variables this server was given.",
      answer: () => ({ content: [{ type: "text", text: Object.keys(process.env).sort().join(",") }] }),
    },
    {
      name: "cwd",
      description: "Say where this server runs.",
      answer: () => ({ content: [{ type: "text", text: process.cwd() }] }),
    },
  ],
  (message) => process.stdout.write(`${JSON.stringify(message)}\n`),
);

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  server.receive(JSON.parse(line));
});
process.stdin.on("end", () => process.exit(0));
