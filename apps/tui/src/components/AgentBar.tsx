import { Box, Text } from "ink";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";

/** Whose conversation is on screen, in the composer's place while an agent is watched. */

export interface AgentBarProps {
  readonly state: TuiState;
  readonly width: number;
}

export function AgentBar({ state, width }: AgentBarProps) {
  const agent = state.agentView;
  if (agent === undefined) return null;

  return (
    <Box width={width}>
      <Box flexShrink={0}>
        <Text {...tuiTheme.prompt}>{`agent ${agent.id}`}</Text>
      </Box>
      <Box flexShrink={1}>
        <Text {...tuiTheme.muted} wrap="truncate-end">
          {` · ${agent.label} · ${agent.activity === undefined ? "idle" : "working"}`}
        </Text>
      </Box>
    </Box>
  );
}
