import { memo } from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import { withBackground } from "@wraith-ai/ui-kit";
import type { Glyphs } from "../glyphs";
import { paintHighlight, type Highlight } from "../selection";
import type { TranscriptLine } from "../state";
import { tuiTheme } from "../theme";
import { BLOCK_PAD, fitWidth, padTo } from "../viewport";

/**
 * Ready-made lines, drawn. Every line arrived coloured and wrapped, so this
 * component formats nothing (§8.1).
 *
 * Memoised because it is the widest part of the tree and a keystroke leaves it
 * alone — which only pays off if the caller hands over the same array twice.
 */

export interface MessageListProps {
  readonly rows: readonly TranscriptLine[];
  /**
   * Columns the block may use, accent column included. Absent means no chrome:
   * the classic frame draws on the terminal's own ground.
   */
  readonly width?: number | undefined;
  readonly glyphs?: Glyphs | undefined;
  /**
   * What a mouse selection covers on each row, by index (§8.3.5). Absent when
   * nothing is selected, which keeps the memo holding while somebody types.
   */
  readonly marks?: readonly (Highlight | undefined)[] | undefined;
}

const PAD = " ".repeat(BLOCK_PAD);

/**
 * The row as it is drawn: padded only where something is painted behind it,
 * and with anything pinned right sitting at the far end.
 */
function rowText(
  text: string,
  right: string | undefined,
  width: number,
  fill: boolean,
): string {
  // Measured, not counted: the pinned text is painted, and its escapes would
  // otherwise book columns they never occupy — a hole in the band's right end.
  const room = right === undefined ? 0 : width - stringWidth(right) - BLOCK_PAD;
  if (right === undefined || room <= 0) return fill ? padTo(text, width) : text;
  return `${padTo(fitWidth(text, room), room)}${right}${PAD}`;
}

export const MessageList = memo(function MessageList({
  rows,
  width,
  glyphs,
  marks,
}: MessageListProps) {
  return (
    <Box flexDirection="column">
      {rows.map((row, index) => {
        // A blank line has to carry a space: an empty `<Text>` collapses, and
        // the paragraph breaks the markdown renderer put there would vanish.
        if (width === undefined || glyphs === undefined) {
          return <Text key={index}>{row.text === "" ? " " : row.text}</Text>;
        }

        const mark = marks?.[index];
        const text =
          mark === undefined
            ? row.text
            : paintHighlight(row.text, mark, tuiTheme.selectionOpen, tuiTheme.selectionClose);

        // The band covers the accent column too, so a prompt reads as one
        // block rather than as text with a stripe of ground beside it.
        if (row.role === "user") {
          return (
            <Text key={index}>
              {withBackground(rowText(` ${PAD}${text}`, row.right, width, true), tuiTheme.bandOpen)}
            </Text>
          );
        }

        const accent = row.text === "" ? undefined : tuiTheme.accent[row.role];

        return (
          <Box key={index}>
            <Text {...(accent ?? {})}>{accent === undefined ? " " : glyphs.accent}</Text>
            <Text>{rowText(`${PAD}${text === "" ? " " : text}`, row.right, width - 1, false)}</Text>
          </Box>
        );
      })}
    </Box>
  );
});
