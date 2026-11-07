import { Box, Static, Text, useWindowSize } from "ink";
import { ActivityLine } from "../components/ActivityLine";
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
 * `<Static>` is required: it prints each line once and never re-renders it,
 * so a long session is not re-laid out on every token. Only what sits below
 * it redraws.
 *
 * Also the fallback where the fullscreen frame fails, so it must work alone.
 */

export interface ClassicProps {
  readonly state: TuiState;
}

export function Classic({ state }: ClassicProps) {
  const window = useWindowSize();
  // A table is fitted when it is written, at the width the terminal has then:
  // the terminal's own scrollback never lays anything out again.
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
        <ActivityLine state={state} />
        <Composer state={state} />
        <StatusBar state={state} />
      </Box>
    </Box>
  );
}
