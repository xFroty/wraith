import type { AgentTool } from "../define";
import type { ToolSource } from "../source";
import { exaSearch } from "./exa";
import { createWebFetchTool, webFetchTool, type WebFetchOptions } from "./fetch";
import { createWebSearchTool, type WebSearch } from "./search";

/**
 * The two network tools, as a source of their own (§7.4).
 *
 * Not built-ins on purpose: a host that does not add this source sends nothing
 * to anybody, and that has to be true without reading a configuration.
 */

export const WEB_SOURCE_ID = "web";

export interface WebToolOptions extends WebFetchOptions {
  /**
   * Where `web_search` asks. Absent means Exa's hosted endpoint, which needs no
   * key; `false` leaves the tool out.
   */
  search?: WebSearch | false;
  /** For the default backend only: lifts its free quota. */
  exaApiKey?: string;
  /** For the default backend only: how a user of this application stores that key. */
  exaKeyHint?: string;
}

export function webToolSource(options: WebToolOptions = {}): ToolSource {
  const tools: AgentTool[] = [createWebFetchTool(options)];

  if (options.search !== false) {
    tools.push(
      createWebSearchTool(
        options.search ??
          exaSearch({
            ...(options.exaApiKey === undefined ? {} : { apiKey: options.exaApiKey }),
            ...(options.exaKeyHint === undefined ? {} : { keyHint: options.exaKeyHint }),
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          }),
      ),
    );
  }

  return {
    id: WEB_SOURCE_ID,
    list: async () => [...tools],
  };
}

/** Both tools as an unconfigured host gets them: for listings and for describing stored calls. */
export const webTools: readonly AgentTool[] = [webFetchTool, createWebSearchTool(exaSearch())];
