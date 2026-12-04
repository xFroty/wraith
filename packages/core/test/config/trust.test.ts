import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "@wraith-ai/testing";
import { readTrust, trustFilePath, writeTrust } from "../../src/config/trust";

let temp: ReturnType<typeof makeTempDir> | undefined;

afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

function home(): string {
  temp = makeTempDir("wraith-trust-");
  return temp.path;
}

describe("remembered trust", () => {
  test("nobody answered: no decision, and no file is made by asking", () => {
    const userDir = home();
    expect(readTrust(userDir, "/work/repo")).toBeUndefined();
    expect(() => readFileSync(trustFilePath(userDir))).toThrow();
  });

  test("an answer is kept per repository, and a second one replaces it", () => {
    const userDir = home();
    writeTrust(userDir, "/work/repo", "trusted");
    writeTrust(userDir, "/work/other", "untrusted");
    expect(readTrust(userDir, "/work/repo")).toBe("trusted");
    expect(readTrust(userDir, "/work/other")).toBe("untrusted");

    writeTrust(userDir, "/work/repo", "untrusted");
    expect(readTrust(userDir, "/work/repo")).toBe("untrusted");
  });

  // A trusted parent must not vouch for a checkout inside it.
  test("a decision covers the exact path, not the directories under it", () => {
    const userDir = home();
    writeTrust(userDir, "/work", "trusted");
    expect(readTrust(userDir, "/work/repo")).toBeUndefined();
  });

  test("a damaged file reads as no answers, and the next answer repairs it", () => {
    const userDir = home();
    writeFileSync(trustFilePath(userDir), "{ not json");
    expect(readTrust(userDir, "/work/repo")).toBeUndefined();

    writeTrust(userDir, "/work/repo", "trusted");
    expect(readTrust(userDir, "/work/repo")).toBe("trusted");
  });

  test("a value other than the two answers is no answer", () => {
    const userDir = home();
    writeFileSync(
      join(userDir, "trusted.json"),
      JSON.stringify({ version: 1, projects: { [join("/", "work", "repo")]: "yes" } }),
    );
    expect(readTrust(userDir, "/work/repo")).toBeUndefined();
  });
});
