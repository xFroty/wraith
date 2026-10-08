import { describe, expect, test } from "bun:test";
import { APP_NAME } from "@wraith-ai/core";
import { hintFor } from "../src/hints";

/**
 * The advice this application adds to the core's errors (§5.15). The core says
 * what is wrong and names no command, so what is held here is that each error
 * a command of ours can fix gets that command, built from `details`.
 */
describe("hintFor", () => {
  test("no model: a provider that is configured, and the user's own file", () => {
    const hint = hintFor({
      code: "model/not-configured",
      details: { profiles: [], providers: ["main", "other"] },
    });

    expect(hint).toContain("--model main:<model>");
    expect(hint).toContain(`${APP_NAME} config set --user defaultModel main:<model>`);
    expect(hint).toContain(`${APP_NAME} models remote main`);
  });

  test("no model and no provider still gives a command with a placeholder", () => {
    expect(hintFor({ code: "model/not-configured", details: {} })).toContain(
      "--model <provider>:<model>",
    );
  });

  test("not signed in: the login command for that provider", () => {
    expect(hintFor({ code: "config/not-signed-in", details: { provider: "codex" } })).toBe(
      `Run "${APP_NAME} login codex".`,
    );
  });

  test("a key written as a setting: the command that stores it properly", () => {
    const hint = hintFor({
      code: "config/invalid",
      details: { path: "providers.main.apiKey", keyFor: "main" },
    });
    expect(hint).toContain(`${APP_NAME} key set main`);
  });

  /** `config/invalid` is every bad setting; only the one with a command gets advice. */
  test("an error with nothing of ours to offer gets no advice", () => {
    expect(hintFor({ code: "config/invalid", details: { issues: [] } })).toBeUndefined();
    expect(hintFor({ code: "config/not-signed-in", details: {} })).toBeUndefined();
    expect(hintFor({ code: "provider/rate-limited", details: {} })).toBeUndefined();
  });
});
