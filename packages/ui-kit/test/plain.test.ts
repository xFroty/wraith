import { describe, expect, test } from "bun:test";
import { ansiTheme, stripAnsi, withBackground } from "../src";

const ESC = String.fromCharCode(27);
const BAND = `${ESC}[48;2;36;36;36m`;

describe("stripAnsi", () => {
  test("removes the colour a theme put in", () => {
    expect(stripAnsi(ansiTheme.danger("boom"))).toBe("boom");
  });
});

describe("withBackground", () => {
  test("paints a bare line from end to end", () => {
    expect(withBackground("hello", BAND)).toBe(`${BAND}hello${ESC}[49m`);
  });

  test("reopens the band after a painted span closes", () => {
    // The whole point: `ansiTheme` closes with a full reset, which would leave
    // everything after `dim` sitting on the terminal's own background.
    const line = `plain ${ansiTheme.dim("dim")} tail`;
    const banded = withBackground(line, BAND);

    expect(banded).toContain(`${ESC}[0m${BAND}`);
    expect(banded.endsWith(`${ESC}[49m`)).toBe(true);
  });

  test("reopens after a bare background-off as well", () => {
    expect(withBackground(`a${ESC}[49mb`, BAND)).toBe(
      `${BAND}a${ESC}[49m${BAND}b${ESC}[49m`,
    );
  });

  test("leaves a colour change alone", () => {
    // `31m` says nothing about the background, so reopening there would be
    // noise in every coloured line.
    expect(withBackground(`${ESC}[31mred`, BAND)).toBe(
      `${BAND}${ESC}[31mred${ESC}[49m`,
    );
  });

  test("changes no text", () => {
    const line = `${ansiTheme.heading("Title")} and ${ansiTheme.code("code()")}`;
    expect(stripAnsi(withBackground(line, BAND))).toBe(stripAnsi(line));
  });

  test("an empty line and an empty colour are left alone", () => {
    expect(withBackground("", BAND)).toBe("");
    expect(withBackground("text", "")).toBe("text");
  });
});
