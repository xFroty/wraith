import type { AgentTool } from "./define";
import { editFileTool } from "./fs/edit-file";
import { globTool } from "./fs/glob";
import { grepTool } from "./fs/grep";
import { listDirTool } from "./fs/list-dir";
import { readFileTool } from "./fs/read-file";
import { writeFileTool } from "./fs/write-file";
import { bashTool } from "./shell/bash";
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

export function builtinToolSource(tools: readonly AgentTool[] = builtinTools): ToolSource {
  return {
    id: BUILTIN_SOURCE_ID,
    list: async () => [...tools],
  };
}
