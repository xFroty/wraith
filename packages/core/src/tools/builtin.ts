import type { AgentTool } from "./define";
import { editFileTool } from "./fs/edit-file";
import { globTool } from "./fs/glob";
import { createGrepTool, type GrepToolOptions } from "./fs/grep";
import { listDirTool } from "./fs/list-dir";
import { readFileTool } from "./fs/read-file";
import { writeFileTool } from "./fs/write-file";
import { createBashTool, type BashToolOptions } from "./shell/bash";
import { BUILTIN_SOURCE_ID, type ToolSource } from "./source";

export interface BuiltinToolOptions extends BashToolOptions, GrepToolOptions {
  /** Replaces the whole set. */
  tools?: readonly AgentTool[];
}

/**
 * The starting set a coding agent grows out of. A new tool takes three steps:
 * write the file, add it here, write its test.
 *
 * Settings for one tool belong in `BuiltinToolOptions`, not on `ToolContext`,
 * which every tool receives. Bash reads `tools.bashPath`; ripgrep reads
 * `tools.ripgrepPath` plus whatever copy the host has compiled in. Each factory
 * reads only its own fields from the whole object: matching setting names to
 * tools would be a string comparison that nothing type-checks.
 */
function toolSet(options: BuiltinToolOptions): readonly AgentTool[] {
  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    listDirTool,
    globTool,
    createGrepTool(options),
    createBashTool(options),
  ];
}

/** The set an unconfigured host gets: for listings and for describing stored calls. */
export const builtinTools: readonly AgentTool[] = toolSet({});

export function builtinToolSource(options: BuiltinToolOptions = {}): ToolSource {
  const tools = options.tools ?? toolSet(options);

  return {
    id: BUILTIN_SOURCE_ID,
    list: async () => [...tools],
  };
}
