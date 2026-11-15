import { Box, Text } from "ink";
import { oneLine } from "@wraith-ai/ui-kit";
import { approvalRows } from "../approval";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";
import { SelectList } from "./SelectList";

/**
 * The permission question, as a card of rows. A handler parks a promise and an
 * answer resolves it. Consent is `Enter` on a row somebody moved to, not a
 * one-key "yes", which a stray keypress can reach.
 *
 * Keys are handled in `App`, where every other key is handled; this only draws.
 */

export interface ApprovalCardProps {
  readonly state: TuiState;
}

export function ApprovalCard({ state }: ApprovalCardProps) {
  const approval = state.approval;
  if (approval === undefined) return null;

  const { request, diff, agent } = approval;
  const danger = tuiTheme.danger[request.danger];
  // What will change, when the tool can say; otherwise the raw arguments. For a
  // write those are a JSON file body, a worse answer than none.
  const input = diff === undefined ? oneLine(request.input, 200) : "";
  const rows = approvalRows(state);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={danger.color} paddingX={1}>
      {/* An agent in the background asks while the person reads something else: say whose question this is. */}
      {agent === undefined ? null : <Text {...tuiTheme.muted}>asked by agent {agent}</Text>}
      <Text>
        <Text bold {...danger}>
          {request.toolName}
        </Text>
        <Text {...tuiTheme.muted}> wants to run ({request.danger})</Text>
      </Text>
      <Text>{request.summary}</Text>
      {input === "" ? null : <Text {...tuiTheme.muted}>{input}</Text>}
      {diff?.map((line, index) => (
        <Text key={index} wrap="truncate-end">
          {line}
        </Text>
      ))}

      <Box flexDirection="column" marginTop={1}>
        <SelectList rows={rows} index={state.approvalChoice} numbered />
      </Box>

      <Text {...tuiTheme.muted}>↑↓ choose · Enter confirms · 1-9 picks · Esc refuses</Text>
    </Box>
  );
}
