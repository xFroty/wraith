import { Box, Text } from "ink";
import { formatCost } from "@wraith-ai/ui-kit";
import { contextMeter, contextPercent } from "../meter";
import type { TuiState } from "../state";
import { contextStyle, tuiTheme } from "../theme";
import { fitWidth } from "../viewport";

/** Where we are, and how full the window is. */

export interface TopBarProps {
  readonly state: TuiState;
  readonly width: number;
}

export function TopBar({ state, width }: TopBarProps) {
  const meter = contextMeter(state);
  const percent = meter === undefined ? undefined : contextPercent(meter);

  const before = [
    state.queue.length === 0 ? undefined : `+${state.queue.length} queued`,
    formatCost(state.costMicros, true),
  ].filter((part): part is string => part !== undefined && part !== "");
  const lead = before.length === 0 ? "" : `${before.join(" · ")}${percent === undefined ? "" : " · "}`;
  const meterText = percent === undefined ? "" : `${percent}% ctx`;

  // Cut from the left: the directory a person recognises is the last part.
  const room = Math.max(0, width - lead.length - meterText.length - 1);
  const left = state.cwd.length <= room ? state.cwd : `…${state.cwd.slice(state.cwd.length - room + 1)}`;

  return (
    <Box width={width} flexShrink={0}>
      <Text {...tuiTheme.location}>{fitWidth(left, room)}</Text>
      <Box flexGrow={1} />
      {lead === "" ? null : <Text {...tuiTheme.location}>{lead}</Text>}
      {meterText === "" ? null : <Text {...contextStyle(percent ?? 0)}>{meterText}</Text>}
    </Box>
  );
}
