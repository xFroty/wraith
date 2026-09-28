import { Box, Static, Text, useWindowSize } from "ink";
import { ApprovalCard } from "../components/ApprovalCard";
import { Composer } from "../components/Composer";
import { EntryField } from "../components/EntryField";
import { MessageList } from "../components/MessageList";
import { OverlayPanel } from "../components/OverlayPanel";
import { StatusBar } from "../components/StatusBar";
import type { TranscriptLine, TuiState } from "../state";
import { rowsOf } from "../viewport";

/**
 * The frame that writes into the terminal's own scrollback.
 *
 * `<Static>` is the condition here, not an optimisation: it prints each line
 * once and never looks at it again, so the ten-thousandth line of a long
 * session does not get re-laid-out on every token of the current one. Below it
 * sits the only part that redraws — the block still being written, the card,
 * the composer and the bar.
 *
 * This is also the fallback renderer for terminals where the fullscreen frame
 * fails (§8.3.2), which is why it has to work on its own rather than as a
 * degraded mode of something else.
 */

export interface ClassicProps {
  readonly state: TuiState;
}

export function Classic({ state }: ClassicProps) {
  const window = useWindowSize();
  // A table is fitted when it is written, at the width the terminal has then:
  // the terminal's own scrollback never lays anything out again (§8.1).
  const fitted = (line: TranscriptLine): TranscriptLine[] =>
    line.table === undefined ? [line] : rowsOf(line, window.columns, 0);
  const pending = state.pending.flatMap(fitted);

  return (
    <Box flexDirection="column">
      <Static items={state.transcript}>
        {(line, index) => {
          const text = fitted(line).map((row) => row.text).join("\n");
          return <Text key={index}>{text === "" ? " " : text}</Text>;
        }}
      </Static>

      <Box flexDirection="column">
        {pending.length === 0 ? null : <MessageList rows={pending} />}
        <OverlayPanel state={state} />
        <EntryField state={state} />
        <ApprovalCard state={state} />
        <Composer state={state} />
        <StatusBar state={state} />
      </Box>
    </Box>
  );
}
