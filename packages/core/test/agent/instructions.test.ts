import { describe, expect, test } from "bun:test";
import {
  instructionFileBlock,
  instructionFilesOf,
  instructionsMessage,
  isInstructionsMessage,
  lastInstructions,
} from "../../src/agent/instructions";
import { hostMessage, userMessage } from "../../src/agent/messages";

/** The message is read back by the loop and by front ends, so its shape is a contract. */

const text = [
  "The working directory is /work.",
  instructionFileBlock("/home/dev/.wraith/AGENTS.md", "Answer in English."),
  instructionFileBlock("/work/AGENTS.md", "Use bun."),
].join("\n\n");

describe("the instructions message", () => {
  test("gives back the text it carries, with or without the replacement line", () => {
    expect(lastInstructions([instructionsMessage(text, false)])).toBe(text);
    expect(lastInstructions([instructionsMessage(text, true)])).toBe(text);
  });

  test("the last one in the history is what the model was last told", () => {
    const history = [instructionsMessage("Use npm.", false), userMessage("hi"), instructionsMessage(text, true)];
    expect(lastInstructions(history)).toBe(text);
    expect(lastInstructions([userMessage("hi")])).toBeUndefined();
  });

  test("only a host message in the frame is one: the user typing the tag is not", () => {
    const framed = instructionsMessage(text, false).content as string;
    expect(isInstructionsMessage(userMessage(framed))).toBe(false);
    expect(isInstructionsMessage(hostMessage("<instruction_files>\nsomething else"))).toBe(false);
    expect(isInstructionsMessage(instructionsMessage(text, false))).toBe(true);
  });

  test("names its files for a front end", () => {
    expect(instructionFilesOf(instructionsMessage(text, false))).toEqual([
      "/home/dev/.wraith/AGENTS.md",
      "/work/AGENTS.md",
    ]);
    expect(instructionFilesOf(instructionsMessage("Be brief.", false))).toEqual([]);
    expect(instructionFilesOf(userMessage("hi"))).toBeUndefined();
  });
});
