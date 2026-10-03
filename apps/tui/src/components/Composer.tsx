import { Box, Text } from "ink";
import { captionFill, rule } from "../box";
import { composerRows } from "../composer";
import type { Glyphs } from "../glyphs";
import { modelCaption, type TuiState } from "../state";
import { tuiTheme } from "../theme";

/**
 * The line being typed, with the caret drawn as an inverted cell.
 *
 * Where the caret is comes from `composerRows` — a pure function, so a test can
 * assert on the position without reading escape codes out of a frame.
 */

export interface ComposerProps {
  readonly state: TuiState;
  /** Chrome: a frame with the model and mode in its bottom edge. */
  readonly width?: number | undefined;
  readonly glyphs?: Glyphs | undefined;
}

/** Only `left` and `right` are drawn; the rules above and below are our own strings. */
function sides(glyphs: Glyphs) {
  return {
    topLeft: "",
    top: "",
    topRight: "",
    left: glyphs.track,
    right: glyphs.track,
    bottomLeft: "",
    bottom: "",
    bottomRight: "",
  };
}

export function Composer({ state, width, glyphs }: ComposerProps) {
  const rows = composerRows({ draft: state.draft, cursor: state.cursor }, state.composerSelection);
  const busy = state.status === "running";
  const marker = glyphs === undefined ? "›" : glyphs.prompt;

  const lines = (
    <Box flexDirection="column">
      {rows.map((row, index) => (
        <Box key={index}>
          <Text {...(busy ? tuiTheme.promptBusy : tuiTheme.prompt)}>
            {index === 0 ? `${marker} ` : "  "}
          </Text>
          {row.selected !== undefined ? (
            // A selection stands in for the caret: it sits at one of its ends.
            <Text>
              {row.text.slice(0, row.selected.from)}
              <Text inverse>{row.text.slice(row.selected.from, row.selected.to)}</Text>
              {row.text.slice(row.selected.to)}
            </Text>
          ) : row.cursor === undefined ? (
            <Text>{row.text === "" ? " " : row.text}</Text>
          ) : (
            <Text>
              {row.text.slice(0, row.cursor)}
              <Text inverse>{row.text.slice(row.cursor, row.cursor + 1) || " "}</Text>
              {row.text.slice(row.cursor + 1)}
            </Text>
          )}
        </Box>
      ))}
    </Box>
  );

  if (width === undefined || glyphs === undefined) {
    return (
      <Box flexDirection="column">
        {lines}
        {state.hint === undefined ? null : <Text {...tuiTheme.muted}>{state.hint}</Text>}
      </Box>
    );
  }

  const border = busy ? tuiTheme.border : tuiTheme.borderFocus;
  // The identity the status bar used to show, in the same shape: a profile
  // alias here would hide which model the next turn actually goes to.
  const model = modelCaption(state.model);
  const caption = ` ${model} · ${state.permission} `;
  const fill = captionFill("bottom", width, caption.length, glyphs);

  return (
    <Box flexDirection="column" width={width}>
      {state.hint === undefined ? null : <Text {...tuiTheme.muted}>{state.hint}</Text>}
      <Text {...border}>{rule("top", width, glyphs)}</Text>
      {/* Ink's own side borders: they grow with the draft, a glyph in a <Text> does not. */}
      <Box
        width={width}
        borderStyle={sides(glyphs)}
        borderTop={false}
        borderBottom={false}
        borderColor={border.color}
        paddingX={1}
      >
        {lines}
      </Box>
      {fill === undefined ? (
        <Text {...border}>{rule("bottom", width, glyphs)}</Text>
      ) : (
        <Box>
          <Text {...border}>{fill.before}</Text>
          <Text {...tuiTheme.caption}>{` ${model} `}</Text>
          <Text {...tuiTheme.border}>·</Text>
          <Text {...tuiTheme.mode[state.permission]}>{` ${state.permission} `}</Text>
          <Text {...border}>{fill.after}</Text>
        </Box>
      )}
    </Box>
  );
}
