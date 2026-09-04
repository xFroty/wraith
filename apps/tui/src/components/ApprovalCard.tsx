import { Box, Text } from "ink";
import { oneLine } from "@wraith-ai/ui-kit";
import { approvalRows } from "../approval";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";

/**
 * The permission question, as a card of rows.
 *
 * The same seam as the CLI's prompt on stderr — a handler parks a promise, an
 * answer resolves it — and the same rule about what counts as consent, only
 * relocated. With a cursor on the card the unambiguous yes is `Enter` on a row
 * somebody moved to, so the single letters went away when the arrows arrived: a
 * card that both has a cursor and a one-key "yes" is two mental models at once,
 * and the one-key half is the one a stray keypress can reach.
 *
 * Keys are handled in `App`, where every other key is handled; this only draws.
 */

export interface ApprovalCardProps {
  readonly state: TuiState;
}

export function ApprovalCard({ state }: ApprovalCardProps) {
  const approval = state.approval;
  if (approval === undefined) return null;

  const { request } = approval;
  const danger = tuiTheme.danger[request.danger];
  const input = oneLine(request.input, 200);
  const rows = approvalRows(state);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={danger.color} paddingX={1}>
      <Text>
        <Text bold {...danger}>
          {request.toolName}
        </Text>
        <Text {...tuiTheme.muted}> wants to run ({request.danger})</Text>
      </Text>
      <Text>{request.summary}</Text>
      {input === "" ? null : <Text {...tuiTheme.muted}>{input}</Text>}

      <Box flexDirection="column" marginTop={1}>
        {rows.map((row, index) => {
          const chosen = index === state.approvalChoice;
          const style =
            row.disabled !== undefined ? tuiTheme.muted : chosen ? tuiTheme.selected : {};

          return (
            <Text key={row.choice} {...style}>
              {chosen ? "❯ " : "  "}
              {index + 1}. {row.label}
              {row.disabled === undefined ? "" : ` — unavailable: ${oneLine(row.disabled, 60)}`}
            </Text>
          );
        })}
      </Box>

      <Text {...tuiTheme.muted}>↑↓ choose · Enter confirms · 1-9 picks · Esc refuses</Text>
    </Box>
  );
}
