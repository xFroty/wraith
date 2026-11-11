import type { Theme } from "@wraith-ai/ui-kit";

/**
 * The slash commands: name, argument syntax and help summary.
 *
 * Two rules the names follow: a slash command has the name of the CLI command
 * that does the same thing and calls the same code, and a command that is a
 * switch is turned off with the same word. The one exception is `models`
 * versus `model`: the CLI command lists, the slash command chooses.
 */

export interface CommandSpec {
  name: string;
  /** Argument syntax, for the help listing. */
  args?: string;
  summary: string;
}

export const COMMANDS: readonly CommandSpec[] = [
  { name: "help", summary: "list these commands" },
  { name: "new", summary: "start a fresh session, keeping this one on disk" },
  { name: "model", args: "[ref]", summary: "switch model and keep it as your default; type to search the catalog" },
  { name: "effort", args: "[level|default]", summary: "how hard the model thinks; kept as your default" },
  { name: "compact", args: "[note]", summary: "summarize the older history now; a note says what to keep" },
  { name: "context", summary: "how full the context window is" },
  { name: "tui", args: "[fullscreen|classic]", summary: "switch frame, or say which one is drawing" },
  { name: "auto", summary: "let the classifier answer permission questions, or stop it" },
  { name: "yolo", summary: "approve everything, where the session allows it" },
  { name: "config", summary: "change a setting, and say which file it went to" },
  { name: "classifier", summary: "how the model in the approving seat behaves" },
  { name: "provider", summary: "connect a provider — its API key or sign-in — then pick a model" },
  { name: "tools", summary: "what the model sees, and what the policy says" },
  { name: "doctor", summary: "what works here: ripgrep, bash, keys, catalog" },
  { name: "resume", args: "[id]", summary: "pick up another session in this project" },
  { name: "rename", args: "[text]", summary: "name this session, or say what it is called" },
  { name: "session-info", summary: "id, title, model, cost and age of this session" },
  { name: "tasks", summary: "background tasks: what is running, and stop one" },
  { name: "mcp", summary: "MCP servers: how each is doing, reconnect, turn one off here" },
  { name: "copy", summary: "copy the last answer, as the model wrote it" },
  { name: "quit", summary: "leave" },
];

export interface ParsedCommand {
  name: string;
  /** Everything after the name, trimmed. Empty when there was nothing. */
  rest: string;
}

/** A line is a command only when it opens with a slash; everything else is a prompt. */
export function parseCommand(line: string): ParsedCommand | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return null;

  const space = trimmed.search(/\s/);
  return space === -1
    ? { name: trimmed.slice(1), rest: "" }
    : { name: trimmed.slice(1, space), rest: trimmed.slice(space + 1).trim() };
}

export function helpLines(theme: Theme): string[] {
  const width = Math.max(...COMMANDS.map((command) => label(command).length));

  return [
    theme.label("commands"),
    ...COMMANDS.map(
      (command) => `  ${label(command).padEnd(width)}  ${theme.dim(command.summary)}`,
    ),
    "",
    theme.label("keys"),
    `  ${"Enter".padEnd(width)}  ${theme.dim("send")}`,
    `  ${"Ctrl+J".padEnd(width)}  ${theme.dim("a new line; so are Shift+Enter and Ctrl+Enter, where the terminal reports them")}`,
    `  ${"Esc".padEnd(width)}  ${theme.dim("cancel the turn in progress")}`,
    `  ${"Shift+Tab".padEnd(width)}  ${theme.dim("ask → auto → yolo")}`,
    `  ${"Tab".padEnd(width)}  ${theme.dim("take the highlighted command or path")}`,
    `  ${"Ctrl+S".padEnd(width)}  ${theme.dim("in /model and /effort: switch for this session only; Enter also saves it as your default")}`,
    `  ${"Alt+V".padEnd(width)}  ${theme.dim("paste an image from the clipboard as [Image #N]; Ctrl+V too, where the terminal lets it through")}`,
    `  ${"↑ ↓".padEnd(width)}  ${theme.dim("walk this session's prompts, or a menu")}`,
    `  ${"PgUp PgDn".padEnd(width)}  ${theme.dim("scroll the fullscreen transcript")}`,
    `  ${"Ctrl+O".padEnd(width)}  ${theme.dim("read the transcript: search, scrollback, $EDITOR")}`,
    `  ${"drag".padEnd(width)}  ${theme.dim("select transcript text; it is copied when you let go")}`,
    `  ${"Ctrl+L".padEnd(width)}  ${theme.dim("redraw the screen, if the terminal has left something behind")}`,
    `  ${"Ctrl+C".padEnd(width)}  ${theme.dim("stop the turn, else clear the line; twice within two seconds leaves")}`,
    "",
  ];
}

function label(command: CommandSpec): string {
  return command.args === undefined ? `/${command.name}` : `/${command.name} ${command.args}`;
}
