import { Box, Text } from "ink";
import { oneLine } from "@wraith-ai/ui-kit";
import type { OpenApproval } from "../state";
import { tuiTheme } from "../theme";

/**
 * The permission question, as a card.
 *
 * The same seam as the CLI's prompt on stderr — a handler parks a promise, this
 * resolves it — and the same rule about the answer: anything that is not
 * clearly a yes is a no. A card that took a stray keypress for consent would be
 * worse than no card, so the keys are handled in `App` where every other key is
 * handled, and this only draws.
 */

export interface ApprovalCardProps {
  readonly approval: OpenApproval;
}

export function ApprovalCard({ approval }: ApprovalCardProps) {
  const { request } = approval;
  const danger = tuiTheme.danger[request.danger];
  const input = oneLine(request.input, 200);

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
      <Text {...tuiTheme.muted}>y allow · a allow the rest of this turn · n or Esc refuse</Text>
    </Box>
  );
}
