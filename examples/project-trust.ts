/**
 * Loading configuration for a project you did not write.
 *
 * A repository can carry its own `.wraith/config.json`, and a `.env` Bun loads
 * without asking. Both can point the agent at programs to run and at servers
 * that receive your API key, so `loadConfig` will not guess: `project` is
 * required, and the answer is yours to give. The core never asks anyone — the
 * question, if there is one, belongs to your host.
 *
 * Two things hold whatever you answer: a project may never turn on yolo or the
 * classifier's auto mode, and a `.env` in it may never move the user's
 * directory. Anything refused comes back in `loaded.ignored`; show it.
 *
 * Run it with:  bun run examples/project-trust.ts
 */

import {
  inspectProject,
  loadConfig,
  type LoadedConfig,
  type ProjectTrust,
} from "@wraith-ai/core";

/** A server working on repositories it was sent: never let them configure it. */
export function forRepositoryFromOutside(cwd: string): LoadedConfig {
  return loadConfig({ cwd, project: "untrusted" });
}

/**
 * A host that remembers answers and asks a person for the rest — the shape of
 * our own CLI. `known` stands in for wherever you keep the answers; to share
 * them with `wraith trust`, keep them with `readTrust` and `writeTrust` under
 * `inspection.paths.userDir`, as the CLI and `createCodingAgent` do.
 */
export async function forInteractiveHost(
  cwd: string,
  known: Map<string, ProjectTrust>,
  ask: (findings: readonly string[]) => Promise<boolean>,
): Promise<LoadedConfig> {
  const inspection = inspectProject({ cwd });

  // Nothing of the project's own to load, so nothing worth a question.
  if (inspection.files.length === 0 && inspection.variables.length === 0) {
    return loadConfig({ cwd, project: "trusted" });
  }

  // The repository, not the directory: its worktrees are not strangers.
  const root = inspection.paths.repoRoot;
  let decision = known.get(root);
  if (decision === undefined) {
    const findings = [
      ...inspection.files,
      ...inspection.variables.map(({ name, file }) => `${file}: ${name}`),
    ];
    decision = (await ask(findings)) ? "trusted" : "untrusted";
    // The "no" is kept as well, so the same question is not asked every time.
    known.set(root, decision);
  }

  return loadConfig({ cwd, project: decision });
}

/** Whatever was decided, say what did not load. */
export function ignoredLines(loaded: LoadedConfig): string[] {
  return loaded.ignored.map(
    (item) => `ignored ${item.setting} from ${item.source} — ${item.reason}`,
  );
}

if (import.meta.main) {
  const loaded = await forInteractiveHost(process.cwd(), new Map(), async (findings) => {
    process.stdout.write(`This project brings its own settings:\n  ${findings.join("\n  ")}\n`);
    process.stdout.write("Trusting it for this example.\n");
    return true;
  });
  process.stdout.write(`${[`project: ${loaded.project}`, ...ignoredLines(loaded)].join("\n")}\n`);
}
