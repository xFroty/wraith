import { Box, Text } from "ink";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";

/**
 * One value being typed, over the composer.
 *
 * A secret is drawn as dots and nothing else — the length is shown because
 * somebody pasting a key needs to see that *something* arrived, and the length
 * of an API key is not the secret.
 */

export interface EntryFieldProps {
  readonly state: TuiState;
}

export function EntryField({ state }: EntryFieldProps) {
  const entry = state.entry;
  if (entry === undefined) return null;

  const shown = entry.secret ? "•".repeat(entry.value.length) : entry.value;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={tuiTheme.panel.color} paddingX={1}>
      <Text>{entry.title}</Text>
      <Text>
        <Text {...tuiTheme.muted}>{entry.label} </Text>
        <Text>{shown}</Text>
        <Text inverse> </Text>
      </Text>
      <Text {...tuiTheme.muted}>
        {entry.optional ? "Enter accepts · empty skips · Esc cancels" : "Enter accepts · Esc cancels"}
      </Text>
    </Box>
  );
}
