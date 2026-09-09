import { Box, Text } from "ink";
import { oneLine } from "@wraith-ai/ui-kit";
import { selectWindow, type SelectRow } from "../select";
import { tuiTheme } from "../theme";

/**
 * Rows with a cursor: the card, the picker and both menus. Keys are not here —
 * `App` owns every binding, because `Esc` and `Ctrl+C` must work over anything.
 */

export interface SelectListProps<T> {
  readonly rows: readonly SelectRow<T>[];
  readonly index: number;
  /** Most rows to draw at once; beyond that the window follows the cursor. */
  readonly height?: number;
  /** Draws `1.`–`9.` shortcuts, for a list short enough to have them. */
  readonly numbered?: boolean;
}

export function SelectList<T>({ rows, index, height, numbered }: SelectListProps<T>) {
  if (rows.length === 0) return null;

  const window = selectWindow(rows.length, index, height ?? rows.length);
  const visible = rows.slice(window.start, window.start + window.count);

  return (
    <Box flexDirection="column">
      {window.above === 0 ? null : (
        <Text {...tuiTheme.muted}>{`  ▲ ${String(window.above)} more`}</Text>
      )}

      {visible.map((row, offset) => {
        const position = window.start + offset;
        const chosen = position === index;
        const style = row.disabled !== undefined ? tuiTheme.muted : chosen ? tuiTheme.selected : {};

        return (
          <Text key={position} {...style} wrap="truncate-end">
            {chosen ? "❯ " : "  "}
            {numbered === true && position < 9 ? `${String(position + 1)}. ` : ""}
            {row.label}
            {row.hint === undefined ? "" : `  ${row.hint}`}
            {row.disabled === undefined ? "" : ` — unavailable: ${oneLine(row.disabled, 60)}`}
          </Text>
        );
      })}

      {window.below === 0 ? null : (
        <Text {...tuiTheme.muted}>{`  ▼ ${String(window.below)} more`}</Text>
      )}
    </Box>
  );
}
