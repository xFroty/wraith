import { describe, expect, test } from "bun:test";
import { resumeModel, sessionModel, createSession } from "../../src/session/session";

/**
 * What a resume carries on with (§5.9.1), read from the meta keys the loop
 * writes. Two readers of one format are two chances to read it differently,
 * which is why this lives beside the format and not in each host.
 */

const withMeta = (meta: Record<string, unknown>) => createSession("s", { meta }, 0);

describe("sessionModel", () => {
  test("gives both references and the effort", () => {
    expect(
      sessionModel(withMeta({ model: "vendor/big", provider: "main", profile: "careful", reasoning: "high" })),
    ).toEqual({ profile: "careful", model: "main:vendor/big", reasoning: "high" });
  });

  test("a session that never ran a turn has nothing to carry on with", () => {
    expect(sessionModel(withMeta({ source: "chat" }))).toEqual({});
  });

  test("an effort cleared to null is no effort", () => {
    expect(sessionModel(withMeta({ reasoning: null })).reasoning).toBeUndefined();
  });
});

describe("resumeModel", () => {
  const session = withMeta({ model: "vendor/big", provider: "main", profile: "careful", reasoning: "high" });

  test("a profile the config still has is used, with the session's effort", () => {
    expect(resumeModel({ models: { careful: { model: "main:vendor/big" } } }, session)).toEqual({
      model: "careful",
      reasoning: "high",
    });
  });

  /** With one provider a bare name resolves as a model id: the wrong model, no error. */
  test("a profile gone from the config falls back to the model it stood for", () => {
    expect(resumeModel({ models: {} }, session).model).toBe("main:vendor/big");
  });

  test("a provider:model reference is taken as it is", () => {
    const direct = withMeta({ model: "vendor/big", provider: "main", profile: "main:vendor/big" });
    expect(resumeModel({ models: {} }, direct)).toEqual({ model: "main:vendor/big" });
  });

  test("nothing to resume, nothing chosen", () => {
    expect(resumeModel({ models: {} }, withMeta({}))).toEqual({});
  });
});
