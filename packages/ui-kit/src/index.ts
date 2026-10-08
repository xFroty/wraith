/**
 * Rendering helpers shared by every terminal front end.
 *
 * Pure functions only — no React, no state. The CLI writes the returned lines
 * to stdout, the TUI renders them inside Ink components.
 */

export const UI_KIT_VERSION = "0.0.0";

export {
  formatCall,
  formatCompaction,
  formatError,
  formatEvent,
  formatFinish,
  oneLine,
  usageLine,
  type ErrorHint,
  type FormatOptions,
  type Rendered,
  type Verdict,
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
  type DeferredTables,
  type MarkdownLine,
  type MarkdownOptions,
  type MarkdownStream,
  type ProseStream,
  type TableBlock,
} from "./markdown";

export { highlight, noHighlight, type HighlightFn } from "./highlight";

export {
  diffStat,
  formatChange,
  formatDiff,
  type ChangeOptions,
  type DiffOptions,
  type DiffStat,
} from "./diff";

export { stripAnsi, withBackground } from "./plain";

export {
  ansiTheme,
  plainTheme,
  themeFor,
  type ColourDepth,
  type Paint,
  type Theme,
} from "./theme";
