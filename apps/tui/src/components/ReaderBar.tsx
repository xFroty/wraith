import { Box, Text } from "ink";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";

/**
 * The one row under the transcript reader: the search box, or what the keys do.
 *
 * Shown in place of the composer and the bar.
 */

export interface ReaderBarProps {
  readonly state: TuiState;
}

const KEYS = "/ search · n N · [ scrollback · e editor · Esc closes";

export function ReaderBar({ state }: ReaderBarProps) {
  const viewer = state.viewer;
  if (viewer === undefined) return null;

  if (viewer.typing !== undefined) {
    return (
      <Box>
        <Text {...tuiTheme.prompt}>search /</Text>
        <Text>{viewer.typing}</Text>
        <Text inverse> </Text>
      </Box>
    );
  }

  if (viewer.query === "") return <Text {...tuiTheme.muted}>{KEYS}</Text>;

  return (
    <Box>
      <Text {...tuiTheme.selected}>
        {viewer.matches.length === 0
          ? `no match for "${viewer.query}"`
          : `${String(viewer.match + 1)}/${String(viewer.matches.length)} for "${viewer.query}"`}
      </Text>
      <Text {...tuiTheme.muted}>{`  ·  ${KEYS}`}</Text>
    </Box>
  );
}
