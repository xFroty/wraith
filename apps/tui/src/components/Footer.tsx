import { Box, Text } from "ink";
import { selectionRange } from "../selection";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";

/** The keys that apply right now, along the bottom. */

export interface Hint {
  readonly key: string;
  readonly label: string;
}

export function footerHints(state: TuiState): Hint[] {
  // Scrolled up: the newest words are arriving off-screen, and `End` is the way
  // back, which nobody guesses.
  const tasks: Hint[] =
    (state.tasksRunning ?? 0) > 0
      ? [{ key: "/tasks", label: `${String(state.tasksRunning)} running` }]
      : [];
  const scrolled: Hint[] = [
    ...tasks,
    ...(state.scroll > 0 ? [{ key: "End", label: "more below" }] : []),
  ];
  // With text selected `Ctrl+C` copies instead, so the footer must not go on
  // promising that it quits.
  const composed = state.composerSelection;
  const selecting =
    (state.selection !== undefined && selectionRange(state.selection) !== undefined) ||
    (composed !== undefined && composed.anchor !== composed.focus);

  // Only the way back and the way to read: nothing typed reaches an agent.
  if (state.agentView !== undefined) {
    return [
      ...scrolled,
      ...(selecting ? [{ key: "Ctrl+C", label: "copy" }] : []),
      { key: "Esc", label: "back" },
      { key: "Ctrl+O", label: "transcript" },
    ];
  }

  if (state.status === "running") {
    return [
      ...scrolled,
      ...(selecting ? [{ key: "Ctrl+C", label: "copy" }] : []),
      { key: "Esc", label: "cancel" },
      { key: "Shift+Tab", label: "mode" },
      { key: "Ctrl+O", label: "transcript" },
    ];
  }

  return [
    ...scrolled,
    { key: "/", label: "commands" },
    { key: "Shift+Tab", label: "mode" },
    { key: "Ctrl+O", label: "transcript" },
    { key: "Ctrl+C", label: selecting ? "copy" : "quit" },
  ];
}

export interface FooterProps {
  readonly state: TuiState;
}

/**
 * Nothing while a card, a list or a field is open: each prints its own keys,
 * and a second row saying the same thing costs a row the card needs.
 */
export function Footer({ state }: FooterProps) {
  if (state.approval !== undefined || state.overlay !== undefined || state.entry !== undefined) {
    return null;
  }

  const hints = footerHints(state);

  return (
    <Box>
      {hints.map((hint, index) => (
        <Box key={hint.key}>
          {index === 0 ? null : <Text {...tuiTheme.keyLabel}>{"   "}</Text>}
          <Text {...tuiTheme.key}>{hint.key}</Text>
          <Text {...tuiTheme.keyLabel}>{`:${hint.label}`}</Text>
        </Box>
      ))}
    </Box>
  );
}
