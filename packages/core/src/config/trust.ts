import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ProjectTrust } from "./load";

/**
 * The answers somebody gave to "trust this project?", kept per repository.
 *
 * In core so every host reads the same answers: a project trusted with the CLI
 * is trusted in a program that asks for the remembered decision. Asking is the
 * host's; this only keeps what was answered.
 */

const TRUST_FILE = "trusted.json";

interface TrustFile {
  version: 1;
  projects: Record<string, ProjectTrust>;
}

export function trustFilePath(userDir: string): string {
  return join(userDir, TRUST_FILE);
}

// Exact paths only: a trusted parent never overrules a child marked untrusted.
function keyFor(root: string): string {
  const full = resolve(root);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function readTrustFile(file: string): TrustFile {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as Partial<TrustFile>;
    return { version: 1, projects: { ...parsed.projects } };
  } catch {
    return { version: 1, projects: {} };
  }
}

/** The stored answer for this repository, or undefined when nobody answered. */
export function readTrust(userDir: string, root: string): ProjectTrust | undefined {
  const decision = readTrustFile(trustFilePath(userDir)).projects[keyFor(root)];
  return decision === "trusted" || decision === "untrusted" ? decision : undefined;
}

export function writeTrust(userDir: string, root: string, decision: ProjectTrust): void {
  const file = trustFilePath(userDir);
  const current = readTrustFile(file);
  current.projects[keyFor(root)] = decision;
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  renameSync(temporary, file);
}
