import { describe, expect, test } from "bun:test";
import { projectSlug, resolveAppPaths } from "../../src/config/paths";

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

describe("project paths", () => {
  test("live in a dot directory beside the code, not loose in the root", () => {
    const paths = resolveAppPaths(linux);
    expect(paths.projectDir).toBe("/work/project/.wraith");
    expect(paths.projectConfig).toBe("/work/project/.wraith/config.json");
    expect(paths.projectLocalConfig).toBe("/work/project/.wraith/config.local.json");
    expect(paths.projectPrompt).toBe("/work/project/.wraith/prompt.md");
  });

  test("use windows separators on windows", () => {
    expect(resolveAppPaths(windows).projectConfig).toBe(
      "C:\\work\\project\\.wraith\\config.json",
    );
  });
});

describe("user paths", () => {
  test("follow XDG on unix", () => {
    const paths = resolveAppPaths(linux);
    expect(paths.userDir).toBe("/home/dev/.config/wraith");
    expect(paths.userConfig).toBe("/home/dev/.config/wraith/config.json");
    expect(paths.userPrompt).toBe("/home/dev/.config/wraith/prompt.md");
  });

  test("honour XDG overrides", () => {
    const paths = resolveAppPaths({
      ...linux,
      env: { XDG_CONFIG_HOME: "/etc/xdg", XDG_DATA_HOME: "/var/data" },
    });
    expect(paths.userConfig).toBe("/etc/xdg/wraith/config.json");
    expect(paths.dataDir).toBe("/var/data/wraith");
  });

  test("use AppData on windows", () => {
    const paths = resolveAppPaths({
      ...windows,
      env: { APPDATA: "C:\\Users\\dev\\AppData\\Roaming" },
    });
    expect(paths.userConfig).toBe("C:\\Users\\dev\\AppData\\Roaming\\wraith\\config.json");
  });

  test("derive AppData when the variable is missing", () => {
    const paths = resolveAppPaths(windows);
    expect(paths.userDir).toBe("C:\\Users\\dev\\AppData\\Roaming\\wraith");
    expect(paths.dataDir).toBe("C:\\Users\\dev\\AppData\\Local\\wraith");
  });
});

describe("data paths", () => {
  test("separate data from configuration", () => {
    const paths = resolveAppPaths(linux);
    expect(paths.dataDir).toBe("/home/dev/.local/share/wraith");
    expect(paths.sessionsDir).toBe("/home/dev/.local/share/wraith/sessions");
    expect(paths.cacheDir).toBe("/home/dev/.local/share/wraith/cache");
    expect(paths.dataDir).not.toBe(paths.userDir);
  });

  test("give every project its own session directory", () => {
    expect(resolveAppPaths(linux).projectSessionsDir).toBe(
      "/home/dev/.local/share/wraith/sessions/-work-project",
    );
    expect(resolveAppPaths(windows).projectSessionsDir).toBe(
      "C:\\Users\\dev\\AppData\\Local\\wraith\\sessions\\C--work-project",
    );
  });
});

describe("projectSlug", () => {
  test("keeps the path readable so a human can find their project", () => {
    expect(projectSlug("H:\\Projekty\\AI-agent")).toBe("H--Projekty-AI-agent");
    expect(projectSlug("/home/dev/my.project")).toBe("-home-dev-my.project");
  });

  test("one dash per replaced character, so different paths stay different", () => {
    expect(projectSlug("H:\\proj")).not.toBe(projectSlug("H:proj"));
  });

  test("truncates a very long path and closes it with a hash", () => {
    const deep = `/home/dev/${"nested/".repeat(40)}project`;
    const slug = projectSlug(deep);

    expect(slug.length).toBeLessThanOrEqual(120);
    expect(slug).not.toBe(projectSlug(`${deep}-other`));
  });
});
