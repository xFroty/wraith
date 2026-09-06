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
  /** Replaces the whole set. Building your own `ToolSource` is usually clearer. */
  tools?: readonly AgentTool[];
}

/**
 * The starting set a coding agent grows out of. Adding one is three steps and
 * deliberately boring (§7): write the file, add it here, write its test.
 *
 * Settings for a single tool belong here rather than on `ToolContext` — that
 * one is passed to every tool, and a shell path means nothing to `read_file`.
 * Two of the seven need an external program and are built from those settings:
 * bash by `tools.bashPath` (§7.2.1), ripgrep by `tools.ripgrepPath` plus
 * whatever copy the host has compiled in (§7.1.1). Each factory reads only its
 * own fields, so both get the whole object — handing settings to tools by
 * matching their names would put the one link between a host's configuration
 * and its tools behind a string comparison nothing type-checks.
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
