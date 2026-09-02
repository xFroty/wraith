import { Box, Text } from "ink";
import { formatCost } from "@wraith-ai/ui-kit";
import { contextMeter, contextPercent } from "../meter";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";

/**
 * Model, permissions, context and money, on one line.
 *
 * Every number arrives finished: the cost comes from the store's own projection
 * of the log and the percentage from `contextUsage()`, which is the function
 * the compactor asks. The bar multiplies nothing and adds nothing up — a status
 * bar that computes is the second place computing, and the two disagree exactly
 * when somebody is looking (§8.3.1, rule 3).
 */

export interface StatusBarProps {
  readonly state: TuiState;
}

export function StatusBar({ state }: StatusBarProps) {
  const meter = contextMeter(state);

  return (
    <Box>
      <Text {...tuiTheme.muted}>{state.status === "running" ? "· running " : "· ready   "}</Text>
      <Text {...tuiTheme.model}>
        {state.model.provider}:{state.model.id}
      </Text>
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
          Always marked as an estimate. The session total is a sum over turns
          and the summary does not carry where each one's figure came from;
          understating confidence in a real invoice is the harmless half of
          that trade, presenting an estimate as one is the half §5.16 is about.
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
