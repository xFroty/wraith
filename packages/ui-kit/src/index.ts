/**
 * Rendering helpers shared by every terminal front end.
 *
 * Pure functions only — no React, no state. The CLI writes the returned lines
 * to stdout, the TUI renders them inside Ink components.
 */

export const UI_KIT_VERSION = "0.0.0";

export {
  formatCall,
  formatEvent,
  oneLine,
  usageLine,
  type FormatOptions,
  type Rendered,
} from "./format-event";

export {
  costLine,
  formatApproval,
  formatCost,
  formatMessage,
  formatModelIdentity,
  formatRecord,
  formatSessionRow,
  messageBody,
  timestamp,
  type MessageFormatOptions,
  type SessionRow,
} from "./format-session";

export {
  createToolStream,
  pairToolResults,
  type ToolGroup,
  type ToolStream,
  type ToolStreamOptions,
  type ToolStreamUpdate,
} from "./tool-stream";

export {
  createProseStream,
  markdownStream,
  renderMarkdown,
  type MarkdownOptions,
  type MarkdownStream,
  type ProseStream,
} from "./markdown";

export { highlight, noHighlight, type HighlightFn } from "./highlight";

export { diffStat, formatDiff, type DiffOptions, type DiffStat } from "./diff";

export { stripAnsi, withBackground } from "./plain";

export { ansiTheme, plainTheme, themeFor, type Paint, type Theme } from "./theme";
