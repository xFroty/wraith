import { Box, Text } from "ink";
import { OVERLAY_ROWS } from "../select";
import type { TuiState } from "../state";
import { tuiTheme } from "../theme";
import { SelectList } from "./SelectList";

/** The session picker and the completion menus, which differ only in the keys. */

export interface OverlayPanelProps {
  readonly state: TuiState;
}

export function OverlayPanel({ state }: OverlayPanelProps) {
  const overlay = state.overlay;
  if (overlay === undefined) return null;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={tuiTheme.panel.color} paddingX={1}>
      {overlay.title === undefined ? null : <Text>{overlay.title}</Text>}

      <SelectList
        rows={overlay.rows}
        index={overlay.index}
        height={overlay.modal ? OVERLAY_ROWS.modal : OVERLAY_ROWS.menu}
      />

      <Text {...tuiTheme.muted}>
        {overlay.kind === "tasks"
          ? "↑↓ choose · Enter stops · Esc closes"
          : overlay.modal
            ? "↑↓ choose · Enter opens · 1-9 picks · Esc closes"
            : "↑↓ choose · Tab completes · Esc dismisses"}
      </Text>
    </Box>
  );
}
