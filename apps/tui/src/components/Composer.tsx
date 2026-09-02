import { Box, Text } from "ink";
import { composerRows } from "../composer";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";

/**
 * The line being typed, with the caret drawn as an inverted cell.
 *
 * Ink has a cursor hook, but the caret has to sit inside text this component
 * lays out itself, and an inverted character is what every terminal already
 * agrees on. Where the caret *is* comes from `composerRows` — a pure function,
 * so a test can assert on the position without reading escape codes out of a
 * frame.
 */

export interface ComposerProps {
  readonly state: TuiState;
}

export function Composer({ state }: ComposerProps) {
  const rows = composerRows({ draft: state.draft, cursor: state.cursor });

  return (
    <Box flexDirection="column">
      {rows.map((row, index) => (
        <Box key={index}>
          <Text {...(state.status === "running" ? tuiTheme.promptBusy : tuiTheme.prompt)}>
            {index === 0 ? "› " : "  "}
          </Text>
          {row.cursor === undefined ? (
            <Text>{row.text === "" ? " " : row.text}</Text>
          ) : (
            <Text>
              {row.text.slice(0, row.cursor)}
              <Text inverse>{row.text.slice(row.cursor, row.cursor + 1) || " "}</Text>
              {row.text.slice(row.cursor + 1)}
            </Text>
          )}
        </Box>
      ))}
      {state.hint === undefined ? null : <Text {...tuiTheme.muted}>{state.hint}</Text>}
    </Box>
  );
}
