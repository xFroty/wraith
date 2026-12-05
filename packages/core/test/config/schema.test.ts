import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { isAgentError, parseConfig } from "@wraith-ai/core";

/** A config from an object, for a host that reads no files. */

describe("parseConfig", () => {
  test("fills every default, and leaves the step limit to the host", () => {
    const config = parseConfig({ defaultModel: "local:small" });

    expect(config.defaultModel).toBe("local:small");
    expect(config.permissions.mode).toBe("ask");
    expect(config.providers).toHaveProperty("openrouter");
    expect(config.limits.maxSteps).toBeUndefined();
  });

  test("a wrong value is config/invalid, naming the setting", () => {
    const error = (() => {
      try {
        parseConfig({ limits: { maxSteps: 0 } });
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();

    expect(isAgentError(error) && error.code).toBe("config/invalid");
    expect((error as Error).message).toContain("limits.maxSteps");
  });

  test("takes a host's own settings beside the core's", () => {
    const config = parseConfig({ theme: "dark" }, z.object({ theme: z.string().default("light") }));
    expect((config as typeof config & { theme: string }).theme).toBe("dark");
  });
});
