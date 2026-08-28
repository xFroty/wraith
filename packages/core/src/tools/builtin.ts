import type { AgentTool } from "./define";
import { editFileTool } from "./fs/edit-file";
import { globTool } from "./fs/glob";
import { createGrepTool, grepTool, type GrepToolOptions } from "./fs/grep";
import { listDirTool } from "./fs/list-dir";
import { readFileTool } from "./fs/read-file";
import { writeFileTool } from "./fs/write-file";
import { bashTool, createBashTool, type BashToolOptions } from "./shell/bash";
import { BUILTIN_SOURCE_ID, type ToolSource } from "./source";

/**
 * The starting set a coding agent grows out of. Adding one is three steps and
 * deliberately boring (§7): write the file, add it here, write its test.
 */
export const builtinTools: readonly AgentTool[] = [
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
  globTool,
  grepTool,
  bashTool,
];

export interface BuiltinToolOptions extends BashToolOptions, GrepToolOptions {
  /** Replaces the whole set. Building your own `ToolSource` is usually clearer. */
  tools?: readonly AgentTool[];
}

/**
 * Settings for a single tool belong where tools are built, not on
 * `ToolContext` — that one is passed to every tool, and a shell path means
 * nothing to `read_file`.
 *
 * Two of the seven need an external program, and both of them can be told where
 * it is: bash by `tools.bashPath` (§7.2.1), ripgrep by `tools.ripgrepPath` plus
 * whatever copy the host has compiled in (§7.1.1). Everything else is built
 * once and shared.
 */
export function builtinToolSource(options: BuiltinToolOptions = {}): ToolSource {
  const tools = options.tools ?? configured(options);

  return {
    id: BUILTIN_SOURCE_ID,
    list: async () => [...tools],
  };
}

function configured(options: BuiltinToolOptions): readonly AgentTool[] {
  const bash: BashToolOptions = {
    ...(options.bashPath === undefined ? {} : { bashPath: options.bashPath }),
    ...(options.shell === undefined ? {} : { shell: options.shell }),
    ...(options.find === undefined ? {} : { find: options.find }),
  };
  const grep: GrepToolOptions = {
    ...(options.ripgrep === undefined ? {} : { ripgrep: options.ripgrep }),
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  };

  return builtinTools.map((tool) => {
    if (tool.name === "bash") return Object.keys(bash).length === 0 ? tool : createBashTool(bash);
    if (tool.name === "grep") return Object.keys(grep).length === 0 ? tool : createGrepTool(grep);
    return tool;
  });
}
