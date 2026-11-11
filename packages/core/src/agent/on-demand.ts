import type { ModelMessage } from "ai";
import { CALL_TOOL_NAME, SEARCH_TOOLS_NAME } from "../tools/on-demand";
import { isHostMessage } from "./messages";

/**
 * What the model is told about tools kept off its list.
 *
 * A host message at the end of the conversation, never a change to the tool
 * list or the system prompt, which open every request: either would cost the
 * whole prompt cache. The last such message in the history is the model's
 * current knowledge, so a compaction, which drops it, brings a fresh one.
 */

const OPEN = "<on_demand_tools>";
const CLOSE = "</on_demand_tools>";
// The model sees a user turn without the host stamp; unsaid, it thanks the user for the list.
const SENDER = "This notice comes from the harness, not from the user.";

export function onDemandNotice(names: readonly string[]): string {
  const body =
    names.length === 0
      ? `No tools are reachable through ${CALL_TOOL_NAME} now.`
      : [
          "These tools are not in your tool list. Get a tool's description and parameters with " +
            `${SEARCH_TOOLS_NAME}, then call it with ${CALL_TOOL_NAME}:`,
          ...names,
        ].join("\n");
  return `${OPEN}\n${SENDER}\n${body}\n${CLOSE}`;
}

/** The last notice the model was given, or nothing when this history holds none. */
export function lastOnDemandNotice(messages: readonly ModelMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || !isHostMessage(message)) continue;
    if (typeof message.content === "string" && message.content.startsWith(OPEN)) {
      return message.content;
    }
  }
  return undefined;
}

/** Whether a host message is this notice, for a front end that draws it as one line. */
export function isOnDemandNotice(message: ModelMessage): boolean {
  return (
    isHostMessage(message) && typeof message.content === "string" && message.content.startsWith(OPEN)
  );
}

/** The names a notice gave, or nothing for a message that is not one. */
export function onDemandNames(message: ModelMessage): string[] | undefined {
  if (!isOnDemandNotice(message) || typeof message.content !== "string") return undefined;
  // The names are the lines with no spaces between the opening sentence and the frame's end.
  return message.content
    .split("\n")
    .slice(1, -1)
    .filter((line) => line !== "" && !/\s/.test(line));
}
