import { describe, expect, test } from "bun:test";
import { resolveConfigPaths } from "../../src/config/paths";

/**
 * The environment is an argument, so both platforms are covered from any CI
 * runner — that is the whole reason it is not read from `process`.
 */

const windows = {
  cwd: "C:\\work\\project",
  home: "C:\\Users\\dev",
  platform: "win32",
  env: {},
};

const linux = {
  cwd: "/work/project",
  home: "/home/dev",
  platform: "linux",
  env: {},
};

describe("resolveConfigPaths", () => {
  test("prefers the project config in the working directory", () => {
    expect(resolveConfigPaths(linux).project).toBe("/work/project/agent.config.json");
    expect(resolveConfigPaths(windows).project).toBe("C:\\work\\project\\agent.config.json");
  });

  test("falls back to the XDG location on unix", () => {
    const paths = resolveConfigPaths(linux);
    expect(paths.user).toBe("/home/dev/.config/agent/agent.config.json");
    expect(paths.data).toBe("/home/dev/.local/share/agent");
  });

  test("honours XDG overrides", () => {
    const paths = resolveConfigPaths({
      ...linux,
      env: { XDG_CONFIG_HOME: "/etc/xdg", XDG_DATA_HOME: "/var/data" },
    });
    expect(paths.user).toBe("/etc/xdg/agent/agent.config.json");
    expect(paths.data).toBe("/var/data/agent");
  });

  test("uses AppData on windows", () => {
    const paths = resolveConfigPaths({
      ...windows,
      env: { APPDATA: "C:\\Users\\dev\\AppData\\Roaming" },
    });
    expect(paths.user).toBe("C:\\Users\\dev\\AppData\\Roaming\\agent\\agent.config.json");
  });

  test("derives AppData when the variable is missing", () => {
    const paths = resolveConfigPaths(windows);
    expect(paths.user).toBe("C:\\Users\\dev\\AppData\\Roaming\\agent\\agent.config.json");
    expect(paths.data).toBe("C:\\Users\\dev\\AppData\\Local\\agent");
  });
});
