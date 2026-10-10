import { Box, Text } from "ink";
import { formatCost } from "@wraith-ai/ui-kit";
import { contextMeter, contextPercent } from "../meter";
import { modelCaption, type TuiState } from "../state";
import { tuiTheme } from "../theme";

/**
 * Model, permissions, context and money, on one line.
 *
 * Every number arrives finished: the cost from the store's projection of the
 * log, the percentage from `contextUsage()`, which the compactor asks. The bar
 * computes nothing; a second sum would disagree with the first.
 */

export interface StatusBarProps {
  readonly state: TuiState;
}

export function StatusBar({ state }: StatusBarProps) {
  const meter = contextMeter(state);

  return (
    <Box>
      <Text {...tuiTheme.muted}>{state.status === "running" ? "· running " : "· ready   "}</Text>
      <Text {...tuiTheme.model}>{modelCaption(state.model)}</Text>
      <Text {...tuiTheme.muted}>{"  "}</Text>
      <Text {...tuiTheme.mode[state.permission]}>{state.permission}</Text>
      {meter === undefined ? null : (
        <Text {...tuiTheme.muted}>
          {"  ctx "}
          {contextPercent(meter)}%
        </Text>
      )}
      <Text {...tuiTheme.muted}>
        {"  "}
        {/*
          Always an estimate, so it never reads as an invoice. The total
          is a sum over turns; the summary does not carry each turn's source.
        */}
        {formatCost(state.costMicros, true)}
      </Text>
      {state.queue.length === 0 ? null : (
        <Text {...tuiTheme.muted}>
          {"  +"}
          {state.queue.length} queued
        </Text>
      )}
    </Box>
  );
}
