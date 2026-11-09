import { join } from "node:path";
import { fileMcpAuthStore, type AppPaths, type McpAuthStore } from "@wraith-ai/core";

/** MCP sign-ins sit beside the providers' ones, one file per server. */
export function mcpAuthStore(paths: AppPaths): McpAuthStore {
  return fileMcpAuthStore(join(paths.userOAuthDir, "mcp"));
}
