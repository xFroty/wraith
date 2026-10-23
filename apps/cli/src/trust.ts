import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  APP_NAME,
  inspectProject,
  type LoadedConfig,
  type ProjectInspection,
  type ProjectTrust,
} from "@wraith-ai/core";
import { type CliIO, writeLine } from "./io";

// The question belongs to this host; the core only loads what it is told to.

/** Where a command runs, and whether that project may configure it — decided once, in main. */
export interface Scope {
  cwd: string;
  project: ProjectTrust;
}

const TRUST_FILE = "trusted.json";
const YES = new Set(["y", "yes"]);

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

/** What the project brings, as the lines a person reads before answering. */
export function describeFindings(inspection: ProjectInspection): string[] {
  const variables = new Map<string, string[]>();
  for (const { name, file } of inspection.variables) {
    variables.set(file, [...(variables.get(file) ?? []), name]);
  }
  return [
    ...inspection.files.flatMap((file) => [`  ${file}`, ...mcpServersIn(file)]),
    ...[...variables].map(([file, names]) => `  ${file} (${names.join(", ")})`),
  ];
}

/** A project's MCP servers start programs the moment it is trusted, so each is named. */
function mcpServersIn(file: string): string[] {
  if (!file.endsWith(".json")) return [];
  let servers: unknown;
  try {
    servers = (JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as { mcpServers?: unknown }).mcpServers;
  } catch {
    return [];
  }
  if (typeof servers !== "object" || servers === null) return [];
  return Object.entries(servers as Record<string, Record<string, unknown>>).map(([name, entry]) => {
    const what =
      typeof entry.url === "string"
        ? entry.url
        : [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])].map(String).join(" ");
    return `    MCP server ${name}: ${what}`;
  });
}

/** The environment an MCP server's `${VAR}` and inherited variables come from: as a provider's does. */
export function mcpEnv(loaded: LoadedConfig): Record<string, string | undefined> {
  const env = providerEnv(loaded);
  return Object.fromEntries(Object.keys(process.env).map((name) => [name, env(name)]));
}

export interface TrustOptions {
  cwd: string;
  /** `--trust`: this run only, never remembered. */
  once: boolean;
}

export async function decideTrust(io: CliIO, options: TrustOptions): Promise<ProjectTrust> {
  const inspection = inspectProject({ cwd: options.cwd });
  // Nothing of the project's own to load, so nothing worth a keypress.
  if (inspection.files.length === 0 && inspection.variables.length === 0) return "trusted";
  if (options.once) return "trusted";

  // The repository, not the checkout: a worktree of a trusted repository is
  // not a stranger.
  const { userDir, repoRoot } = inspection.paths;
  const stored = readTrust(userDir, repoRoot);
  if (stored !== undefined) return stored;

  if (!io.interactive) {
    writeLine(
      io.err,
      `note: ${repoRoot} has project settings that were not loaded, because the project is not trusted. ` +
        `Run "${APP_NAME} trust" there, or pass --trust.`,
    );
    return "untrusted";
  }

  // stderr, not stdout: stdout may be a pipe, and the question has to reach a person.
  writeLine(io.err, `${repoRoot} brings its own ${APP_NAME} settings:`);
  for (const line of describeFindings(inspection)) writeLine(io.err, line);
  writeLine(
    io.err,
    "A project's settings can point the agent at programs to run and at servers that receive your API key.",
  );
  const answer = (await io.readLine("Trust this project? [y/N] ")) ?? "";

  // Anything that is not clearly a yes is a no, and the no is remembered too.
  const decision: ProjectTrust = YES.has(answer.trim().toLowerCase()) ? "trusted" : "untrusted";
  writeTrust(userDir, repoRoot, decision);
  if (decision === "untrusted") {
    writeLine(io.err, `Project settings ignored. "${APP_NAME} trust" changes your mind.`);
  }
  return decision;
}

/** `wraith trust` and `wraith trust --revoke`. */
export function trustCommand(cwd: string, revoke: boolean): string {
  const inspection = inspectProject({ cwd });
  const { userDir, repoRoot } = inspection.paths;
  writeTrust(userDir, repoRoot, revoke ? "untrusted" : "trusted");
  const found = describeFindings(inspection);
  return [
    revoke
      ? `${repoRoot} is not trusted: its settings will be ignored.`
      : `${repoRoot} is trusted: its settings will be loaded.`,
    ...(found.length === 0 ? [] : ["", "It brings:", ...found]),
  ].join("\n");
}

/**
 * Whether Bun put the working directory's `.env` files into `process.env`.
 * Only a run from source does; the binary is built without it.
 */
export function loadsDotEnv(): boolean {
  return Bun.embeddedFiles.length === 0;
}

/**
 * Provider keys for the registry. A key that a distrusted project's `.env`
 * declares is withheld: it is somebody else's account, one on which our
 * conversation would be visible.
 */
export function providerEnv(loaded: LoadedConfig): (variable: string) => string | undefined {
  const refused =
    loaded.project === "untrusted" && loadsDotEnv() ? new Set(loaded.workspaceEnvKeys) : new Set<string>();
  return (variable) => (refused.has(variable) ? undefined : process.env[variable]);
}

/** The lines `doctor` and `config show` print about trust, so nothing is ignored silently. */
export function trustReport(loaded: LoadedConfig): string[] {
  const lines = [`project: ${loaded.project}`];
  for (const item of loaded.ignored) {
    lines.push(`  ignored ${item.setting} from ${item.source} — ${item.reason}`);
  }
  return lines;
}
