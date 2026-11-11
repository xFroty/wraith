import { describe, test } from "bun:test";
import { type SessionBackendHarness, makeTempDir, sessionBackendContract } from "@wraith-ai/testing";
import { createFileSessionBackend } from "../../src/session/file-store";
import { createMemorySessionBackend } from "../../src/session/memory-store";

/**
 * L4 — the backend contract, from the suite an adapter outside this repository
 * runs. The two backends shipped here are held to exactly what it is.
 */

function memoryHarness(): SessionBackendHarness {
  const backend = createMemorySessionBackend();
  return { backend, reopen: () => backend };
}

function fileHarness(): SessionBackendHarness {
  const tmp = makeTempDir("wraith-backend-");
  const open = () => createFileSessionBackend({ dir: tmp.file("sessions") });
  return { backend: open(), reopen: open, cleanup: () => tmp.cleanup() };
}

const implementations: [string, () => SessionBackendHarness][] = [
  ["memory", memoryHarness],
  ["file", fileHarness],
];

for (const [name, make] of implementations) {
  describe(`SessionBackend contract — ${name}`, () => {
    for (const check of sessionBackendContract(make)) test(check.name, check.run);
  });
}
