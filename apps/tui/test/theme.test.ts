import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { DANGER_LEVELS } from "@wraith-ai/core";
import { APPROVAL_MODES } from "../src/state";
import { contextStyle, tuiTheme } from "../src/theme";

/**
 * Colour has to be guarded rather than asserted.
 *
 * Ink emits no colour at all when stdout is not a terminal, which every test
 * process is: `renderToString(<Text color="cyan">x</Text>)` gives back `"x"`.
 * So a test claiming the model is teal has nothing to look at and passes
 * whatever the component does — the same shape of green test as the classifier
 * one from M5.5, which passed because the model stayed silent.
 *
 * What holds the decision instead is the guard below, in the shape of L0 (§10):
 * chrome takes its colour from `theme.ts` or from nowhere. Without it, step 8
 * adds the seventh component with its own private map and nobody sees it.
 */

const tuiRoot = resolve(import.meta.dir, "..");

function walk(dir: string): string[] {
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      found.push(...walk(full));
    } else if (/\.tsx?$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

function posix(path: string): string {
  return path.split(sep).join("/");
}

/** Heuristic, like the core guard: this catches drift, it does not parse JSX. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const LITERAL_COLOUR = [
  // A named colour written straight into a prop: color="cyan".
  /\b(?:color|borderColor|backgroundColor)\s*=\s*["']/,
  // Ink's own dimming, which is a colour decision like any other.
  /\bdimColor\b/,
  // A hex that escaped the palette.
  /#[0-9a-fA-F]{6}\b/,
];

describe("chrome colour lives in one file", () => {
  test("no component names a colour of its own", () => {
    const violations: string[] = [];

    for (const file of walk(join(tuiRoot, "src"))) {
      const relativePath = posix(relative(tuiRoot, file));
      if (relativePath === "src/theme.ts") continue;

      const source = stripComments(readFileSync(file, "utf8"));
      if (LITERAL_COLOUR.some((pattern) => pattern.test(source))) {
        violations.push(relativePath);
      }
    }

    expect(violations).toEqual([]);
  });

  test("the guard actually reads something", () => {
    expect(walk(join(tuiRoot, "src")).length).toBeGreaterThan(0);
  });
});

describe("every role a component can ask for exists", () => {
  /**
   * A missing entry is `undefined` spread into `<Text>`, which draws in the
   * terminal's default colour and looks like a design choice rather than a
   * gap. Adding a danger level or a permission mode has to fail here instead.
   */
  test("each permission mode is coloured", () => {
    for (const mode of APPROVAL_MODES) {
      expect(tuiTheme.mode[mode]?.color).toBeString();
    }
  });

  test("each danger level is coloured", () => {
    for (const level of DANGER_LEVELS) {
      expect(tuiTheme.danger[level]?.color).toBeString();
    }
  });

  /**
   * The record is exhaustive at compile time; what a test can add is that the
   * two roles which interrupt a conversation are told apart at a glance.
   */
  test("a tool and a failure do not share an accent, and prose has none", () => {
    expect(tuiTheme.accent.tool?.color).not.toBe(tuiTheme.accent.error?.color);
    expect(tuiTheme.accent.assistant).toBeUndefined();
    expect(tuiTheme.accent.user).toBeUndefined();
  });

  test("the context meter escalates rather than staying one colour", () => {
    expect(contextStyle(10)).not.toEqual(contextStyle(75));
    expect(contextStyle(75)).not.toEqual(contextStyle(95));
  });

  test("the levels that mean 'this changes something' do not read as safe", () => {
    expect(tuiTheme.danger.exec.color).not.toBe(tuiTheme.danger.read.color);
    expect(tuiTheme.danger.write.color).not.toBe(tuiTheme.danger.read.color);
  });
});
