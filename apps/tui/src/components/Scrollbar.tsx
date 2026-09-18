import { Box, Text } from "ink";
import type { Glyphs } from "../glyphs";
import { tuiTheme } from "../theme";
import { thumb } from "../viewport";

/** Where the window sits in the transcript. Absent when everything fits. */

export interface ScrollbarProps {
  readonly total: number;
  readonly height: number;
  readonly above: number;
  readonly glyphs: Glyphs;
}

export function Scrollbar({ total, height, above, glyphs }: ScrollbarProps) {
  if (height <= 0) return null;

  const { start, size } = thumb(total, height, above);
  const rows = Array.from({ length: height }, (_, row) => row >= start && row < start + size);
  const idle = total <= height;

  return (
    <Box flexDirection="column">
      {rows.map((filled, row) => (
        <Text key={row} {...(idle || !filled ? tuiTheme.track : tuiTheme.thumb)}>
          {idle ? " " : filled ? glyphs.thumb : glyphs.track}
        </Text>
      ))}
    </Box>
  );
}
