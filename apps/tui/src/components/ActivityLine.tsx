import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { formatDuration } from "@wraith-ai/core";
import { GLYPHS } from "../glyphs";
import { type Activity, type TuiState, onScreen } from "../state";
import { type TextStyle, tuiTheme } from "../theme";

/**
 * What a running turn is doing, from its events. The clock is ours because it ticks between
 * them; the length the turn took in the end is the core's, on the line that closes it.
 */

export interface ActivityLineProps {
  readonly state: TuiState;
}

export function activityLabel(activity: Activity, asking: boolean): string {
  if (asking) return "Waiting for you";
  switch (activity.kind) {
    case "waiting":
      return "Waiting";
    case "working":
      return "Working";
    case "thinking":
      return "Thinking";
    case "writing":
      return "Writing";
    case "compacting":
      return "Compacting";
    case "preparing":
      return `Preparing ${named(activity.tools)}`;
    case "running":
      return `Running ${named(activity.tools)}`;
  }
}

/** Calls running side by side read as the first one and how many more. */
function named(tools: readonly string[]): string {
  const [first] = tools;
  if (first === undefined) return "a tool";
  return tools.length === 1 ? first : `${first} +${String(tools.length - 1)}`;
}

/** Faded until the step's first chunk arrives; a card waiting on a person is not that wait. */
export function activityStyle(activity: Activity, asking: boolean): TextStyle {
  return activity.kind === "waiting" && !asking ? tuiTheme.muted : tuiTheme.activity;
}

/** Whole seconds, as the clock ticks: `formatDuration` gives a sub-second time in ms. */
export function clockText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return seconds === 0 ? "0s" : formatDuration(seconds * 1_000);
}

export function ActivityLine({ state }: ActivityLineProps) {
  const activity = onScreen(state).activity;
  const since = activity?.since;
  const [, setTick] = useState(0);

  // A frame a second, and only during a turn: every frame repaints the whole screen.
  useEffect(() => {
    if (since === undefined) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 1_000);
    return () => clearInterval(timer);
  }, [since]);

  if (activity === undefined) return null;

  const asking = state.approval !== undefined;
  const style = activityStyle(activity, asking);
  const glyph = GLYPHS.activity;

  // A blank row on either side, so the line reads apart from the transcript and the composer.
  return (
    <Box marginTop={1} marginBottom={1}>
      <Box flexShrink={1}>
        <Text {...style} wrap="truncate-end">
          {`${glyph} ${activityLabel(activity, asking)}…`}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text {...tuiTheme.muted}>{` (${clockText(Date.now() - activity.since)})`}</Text>
      </Box>
    </Box>
  );
}
