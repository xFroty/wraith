/**
 * What the terminal would be showing, from the bytes a front end wrote.
 *
 * `plainText` answers "what was ever written", which is the wrong question for
 * a frame: a front end that draws correctly writes every line many times, and
 * one that leaves a stale row behind writes nothing unusual at all. Only the
 * screen state tells those two apart — so this replays the escapes onto a grid
 * the way a terminal does, and the assertion becomes "what is on screen now".
 *
 * Deliberately small: the sequences Ink emits, and nothing else. Anything
 * unrecognised is skipped rather than printed, because a half-understood escape
 * drawn as text is worse than one ignored.
 */

const ESC = String.fromCharCode(27);

export interface ScreenOptions {
  columns?: number;
  rows?: number;
}

export interface Screen {
  /** Every row, top to bottom, right-trimmed. */
  rows: string[];
  /** The rows as one string, for `toContain` and for a failure message. */
  text: string;
}

interface Grid {
  cells: string[][];
  columns: number;
  rows: number;
  row: number;
  column: number;
}

function blankRow(columns: number): string[] {
  return Array.from({ length: columns }, () => " ");
}

function scroll(grid: Grid): void {
  grid.cells.shift();
  grid.cells.push(blankRow(grid.columns));
  grid.row = grid.rows - 1;
}

function put(grid: Grid, character: string): void {
  if (grid.column >= grid.columns) {
    grid.column = 0;
    grid.row += 1;
    if (grid.row >= grid.rows) scroll(grid);
  }
  const row = grid.cells[grid.row];
  if (row !== undefined) row[grid.column] = character;
  grid.column += 1;
}

function eraseRow(grid: Grid, from: number, to: number): void {
  const row = grid.cells[grid.row];
  if (row === undefined) return;
  for (let column = from; column <= to && column < grid.columns; column += 1) {
    row[column] = " ";
  }
}

/** A CSI sequence's numeric parameters, with a default for an omitted one. */
function parameters(raw: string, fallback: number): number[] {
  if (raw === "") return [fallback];
  return raw.split(";").map((value) => (value === "" ? fallback : Number(value)));
}

export function screenOf(written: string, options: ScreenOptions = {}): Screen {
  const columns = options.columns ?? 80;
  const rows = options.rows ?? 24;
  const grid: Grid = {
    cells: Array.from({ length: rows }, () => blankRow(columns)),
    columns,
    rows,
    row: 0,
    column: 0,
  };

  let index = 0;
  while (index < written.length) {
    const character = written[index] ?? "";

    if (character === ESC) {
      const next = written[index + 1];

      // OSC: ends at BEL or ST. Nothing it carries reaches the grid.
      if (next === "]") {
        const end = written.indexOf(String.fromCharCode(7), index);
        const st = written.indexOf(`${ESC}\\`, index);
        const stop = end === -1 ? st : st === -1 ? end : Math.min(end, st);
        index = stop === -1 ? written.length : stop + (stop === st ? 2 : 1);
        continue;
      }

      if (next !== "[") {
        // Two-byte escapes. `ESC 7`/`ESC 8` and friends are not emitted here.
        index += 2;
        continue;
      }

      const match = /^\[([?0-9;]*)([@-~])/.exec(written.slice(index));
      if (match === null) {
        index += 2;
        continue;
      }

      const raw = match[1] ?? "";
      const final = match[2] ?? "";
      index += match[0].length;

      // Private modes: alternate screen, cursor visibility, mouse tracking.
      // Switching buffers clears, which is what the real one looks like.
      if (raw.startsWith("?")) {
        if ((raw === "?1049" || raw === "?47") && (final === "h" || final === "l")) {
          grid.cells = Array.from({ length: rows }, () => blankRow(columns));
          grid.row = 0;
          grid.column = 0;
        }
        continue;
      }

      const values = parameters(raw, final === "J" || final === "K" ? 0 : 1);
      const first = values[0] ?? 1;

      switch (final) {
        case "A":
          grid.row = Math.max(0, grid.row - first);
          break;
        case "B":
          grid.row = Math.min(rows - 1, grid.row + first);
          break;
        case "C":
          grid.column = Math.min(columns - 1, grid.column + first);
          break;
        case "D":
          grid.column = Math.max(0, grid.column - first);
          break;
        case "E":
          grid.row = Math.min(rows - 1, grid.row + first);
          grid.column = 0;
          break;
        case "F":
          grid.row = Math.max(0, grid.row - first);
          grid.column = 0;
          break;
        case "G":
          grid.column = Math.max(0, Math.min(columns - 1, first - 1));
          break;
        case "H":
        case "f":
          grid.row = Math.max(0, Math.min(rows - 1, first - 1));
          grid.column = Math.max(0, Math.min(columns - 1, (values[1] ?? 1) - 1));
          break;
        case "J": {
          const mode = values[0] ?? 0;
          if (mode === 2 || mode === 3) {
            grid.cells = Array.from({ length: rows }, () => blankRow(columns));
            grid.row = 0;
            grid.column = 0;
            break;
          }
          if (mode === 0) {
            eraseRow(grid, grid.column, columns - 1);
            for (let row = grid.row + 1; row < rows; row += 1) {
              grid.cells[row] = blankRow(columns);
            }
            break;
          }
          eraseRow(grid, 0, grid.column);
          for (let row = 0; row < grid.row; row += 1) grid.cells[row] = blankRow(columns);
          break;
        }
        case "K": {
          const mode = values[0] ?? 0;
          if (mode === 0) eraseRow(grid, grid.column, columns - 1);
          else if (mode === 1) eraseRow(grid, 0, grid.column);
          else eraseRow(grid, 0, columns - 1);
          break;
        }
        default:
          break;
      }
      continue;
    }

    if (character === "\n") {
      grid.row += 1;
      grid.column = 0;
      if (grid.row >= rows) scroll(grid);
      index += 1;
      continue;
    }

    if (character === "\r") {
      grid.column = 0;
      index += 1;
      continue;
    }

    // Everything else prints. Control bytes we did not name are dropped.
    if (character.charCodeAt(0) >= 0x20) put(grid, character);
    index += 1;
  }

  const lines = grid.cells.map((row) => row.join("").replace(/\s+$/, ""));
  return { rows: lines, text: lines.join("\n") };
}
