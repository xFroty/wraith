import {
  builtinSubagents,
  loadSubagents,
  type AppPaths,
  type SkippedSubagentFile,
  type SubagentType,
} from "@wraith-ai/core";

/**
 * The kinds of agent this workspace's agent can start: the two built in, then
 * the user's files, then the project's. One function, because `doctor` reports
 * what a run uses, and two readers of the same directories would disagree.
 */

export interface WorkspaceAgents {
  agents: Record<string, SubagentType>;
  /** Files that gave no agent, for the start of a run and for `doctor`. */
  skipped: SkippedSubagentFile[];
  /** Where files are looked for, in the order they are read. */
  dirs: string[];
}

/**
 * Takes the paths a config was loaded with, never ones resolved afresh: those
 * carry no directory for a project that was not trusted, which is the whole of
 * what keeps a stranger's repository from handing the agent a role.
 */
export async function loadAgents(place: { paths: AppPaths }): Promise<WorkspaceAgents> {
  const { paths } = place;
  // The project's last, so a trusted project's kind stands in for the user's of that name.
  const dirs = [
    paths.userAgentsDir,
    ...(paths.projectAgentsDir === undefined ? [] : [paths.projectAgentsDir]),
  ];

  const { agents, skipped } = await loadSubagents(dirs);
  return { agents: { ...builtinSubagents, ...agents }, skipped, dirs };
}

/** What a person is told about a file that gave no agent. */
export function agentNotices(skipped: readonly SkippedSubagentFile[]): string[] {
  return skipped.map((file) => `agent file not used: ${file.path} — ${file.reason}`);
}
