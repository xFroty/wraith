import type { Theme } from "@wraith-ai/ui-kit";

/**
 * The slash commands, as a table.
 *
 * Two naming rules from §8.3.4, both free and both easy to lose: a slash
 * command carries the name of the CLI command doing the same thing and calls
 * the same code, and a command that is a switch turns itself off with the same
 * word. The one deliberate exception is `models` versus `model` — the CLI
 * command lists, the slash command chooses.
 *
 * A table rather than a switch with the help text written twice: the second
 * copy is the one that goes stale.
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
  { name: "model", args: "[ref]", summary: "switch model for this session; type to search the catalog" },
  { name: "effort", args: "[level|default]", summary: "how hard the model thinks, for this session" },
  { name: "compact", args: "[note]", summary: "summarize the older history now; a note says what to keep" },
  { name: "context", summary: "how full the context window is" },
  { name: "tui", args: "[fullscreen|classic]", summary: "switch frame, or say which one is drawing" },
  { name: "auto", summary: "let the classifier answer permission questions, or stop it" },
  { name: "yolo", summary: "approve everything, where the session allows it" },
  { name: "config", summary: "change a setting, and say which file it went to" },
  { name: "classifier", summary: "how the model in the approving seat behaves" },
  { name: "provider", summary: "add a provider, or store its API key" },
  { name: "tools", summary: "what the model sees, and what the policy says" },
  { name: "doctor", summary: "what works here: ripgrep, bash, keys, catalog" },
  { name: "resume", args: "[id]", summary: "pick up another session in this project" },
  { name: "rename", args: "[text]", summary: "name this session, or say what it is called" },
  { name: "session-info", summary: "id, title, model, cost and age of this session" },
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
    `  ${"Ctrl+S".padEnd(width)}  ${theme.dim("in /model: make the highlighted model this project's default")}`,
    `  ${"Ctrl+G".padEnd(width)}  ${theme.dim("in /model: make it every project's default; a project's own still wins")}`,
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
