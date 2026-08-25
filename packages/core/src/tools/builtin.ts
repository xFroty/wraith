import type { AgentTool } from "./define";
import { editFileTool } from "./fs/edit-file";
import { globTool } from "./fs/glob";
import { grepTool } from "./fs/grep";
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

export interface BuiltinToolOptions extends BashToolOptions {
  /** Replaces the whole set. Building your own `ToolSource` is usually clearer. */
  tools?: readonly AgentTool[];
}

/**
 * Settings for a single tool belong where tools are built, not on
 * `ToolContext` — that one is passed to every tool, and a shell path means
 * nothing to `read_file`.
 */
export function builtinToolSource(options: BuiltinToolOptions = {}): ToolSource {
  const tools =
    options.tools ??
    (options.bashPath === undefined
      ? builtinTools
      : builtinTools.map((tool) => {
          if (tool.name !== "bash") return tool;
          const bashPath = options.bashPath;
          return bashPath === undefined ? tool : createBashTool({ bashPath });
        }));

  return {
    id: BUILTIN_SOURCE_ID,
    list: async () => [...tools],
  };
}
