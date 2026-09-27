import { describe, expect, test } from "bun:test";
import { defineApp, envVar } from "../../src/app";
import { findProjectRoot, projectSlug, resolveAppPaths } from "../../src/config/paths";
import { posix, win32 } from "node:path";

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

/**
 * A different product built on this core (§5.15). Its whole value is that the
 * branded name reaches every derived path — a constant left behind anywhere
 * would send that product to a directory belonging to this one.
 */
describe("another product's identity", () => {
  const forge = defineApp({ name: "forge" });

  test("every path carries the branded directory", () => {
    const paths = resolveAppPaths({ ...linux, app: forge });
    expect(paths.projectDir).toBe("/work/project/.forge");
    expect(paths.projectConfig).toBe("/work/project/.forge/config.json");
    expect(paths.userDir).toBe("/home/dev/.forge");
    expect(paths.userCredentials).toBe("/home/dev/.forge/credentials.json");
    expect(paths.cacheDir).toBe("/home/dev/.forge/cache");
  });

  test("the relocation variable carries the branded prefix", () => {
    const paths = resolveAppPaths({
      ...linux,
      app: forge,
      env: { FORGE_HOME: "/var/lib/forge", WRAITH_HOME: "/should/be/ignored" },
    });
    expect(paths.userDir).toBe("/var/lib/forge");
  });

  test("the project directory is looked for by the branded name", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/work/project/packages/core",
      app: forge,
      hasProjectDir: (directory) => directory === "/work/project",
    });
    expect(paths.projectRoot).toBe("/work/project");
  });

  /**
   * The M5 bug, one rename away from coming back: the guard that stops the walk
   * upwards from calling the home directory a project has to test the *host's*
   * directory name. Guarding `.forge` against `.wraith` guards against nothing,
   * and fails the same silent way — every repository under the home directory
   * quietly sharing one config and one session directory.
   */
  test("the home directory is still not a project under a different name", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/home/dev/some-repo",
      app: forge,
      // Every ancestor claims a project directory, home included.
      hasProjectDir: () => true,
    });
    expect(paths.projectRoot).toBe("/home/dev/some-repo");
  });

  test("defineApp derives the directory and prefix from the name alone", () => {
    expect(defineApp({ name: "forge" })).toEqual({
      name: "forge",
      projectDirName: ".forge",
      envPrefix: "FORGE",
    });
  });

  test("either derived value can be overridden on its own", () => {
    expect(defineApp({ name: "forge", envPrefix: "FRG" }).envPrefix).toBe("FRG");
    expect(defineApp({ name: "forge", projectDirName: ".config-forge" }).projectDirName).toBe(
      ".config-forge",
    );
  });

  test("passing no identity is this product, unchanged", () => {
    expect(resolveAppPaths(linux).projectDir).toBe("/work/project/.wraith");
    expect(envVar("MODEL")).toBe("WRAITH_MODEL");
  });
});

describe("project paths", () => {
  test("live in a dot directory beside the code, not loose in the root", () => {
    const paths = resolveAppPaths(linux);
    expect(paths.projectRoot).toBe("/work/project");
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

describe("finding the project root", () => {
  test("walks up to the nearest directory holding one", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/work/project/packages/core",
      hasProjectDir: (directory) => directory === "/work/project",
    });

    // Running from a subdirectory must not lose the team's configuration, nor
    // file sessions under the subdirectory's own slug.
    expect(paths.projectRoot).toBe("/work/project");
    expect(paths.projectConfig).toBe("/work/project/.wraith/config.json");
    expect(paths.projectSessionsDir).toBe("/home/dev/.wraith/projects/-work-project/sessions");
  });

  test("falls back to the working directory when nothing is found", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/tmp/scratch",
      hasProjectDir: () => false,
    });
    expect(paths.projectRoot).toBe("/tmp/scratch");
    expect(paths.projectDir).toBe("/tmp/scratch/.wraith");
  });

  /**
   * Found by running the CLI, not by a test: on Windows most repositories sit
   * under the user's home, the walk upwards reached `~/.wraith`, and every one
   * of them quietly became the same "project" — one config, one session
   * directory, no error anywhere.
   */
  test("does not mistake the personal directory for a project", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/home/dev/scratch/thing",
      // The probe answers truthfully: ~/.wraith really does exist.
      hasProjectDir: (directory) => directory === "/home/dev",
    });

    expect(paths.projectRoot).toBe("/home/dev/scratch/thing");
    expect(paths.projectConfig).toBe("/home/dev/scratch/thing/.wraith/config.json");
  });

  test("ignores the personal directory case-insensitively on windows", () => {
    const paths = resolveAppPaths({
      ...windows,
      cwd: "C:\\Users\\Dev\\scratch",
      home: "C:\\Users\\dev",
      hasProjectDir: (directory) => directory.toLowerCase() === "c:\\users\\dev",
    });

    expect(paths.projectRoot).toBe("C:\\Users\\Dev\\scratch");
  });

  test("a relocated home still shields the directory it points at", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/var/lib/wraith/work",
      env: { WRAITH_HOME: "/var/lib/wraith/.wraith" },
      hasProjectDir: (directory) => directory === "/var/lib/wraith",
    });

    expect(paths.projectRoot).toBe("/var/lib/wraith/work");
  });

  /**
   * The fallback, not the walk: started from the home directory itself, the walk
   * gives up at cwd, and cwd's `.wraith` is the user's own. As a project it was
   * read twice, asked about as a stranger's, and written to a local file nothing
   * else reads (§M7.6, point 10).
   */
  test("started from the home directory, there is no project, only the user's files", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/home/dev",
      // Truthfully: ~/.wraith exists, and nothing above it has one.
      hasProjectDir: (directory) => directory === "/home/dev",
    });

    expect(paths.projectDir).toBeUndefined();
    expect(paths.projectConfig).toBeUndefined();
    expect(paths.projectLocalConfig).toBeUndefined();
    expect(paths.projectPrompt).toBeUndefined();
    // Sessions still need a home of their own.
    expect(paths.projectRoot).toBe("/home/dev");
    expect(paths.projectSessionsDir).toBe("/home/dev/.wraith/projects/-home-dev/sessions");
  });

  test("the same without a probe, and on windows whatever the case", () => {
    expect(resolveAppPaths({ ...linux, cwd: "/home/dev" }).projectConfig).toBeUndefined();
    expect(resolveAppPaths({ ...windows, cwd: "C:\\users\\DEV" }).projectConfig).toBeUndefined();
  });

  test("the same when the working directory holds the relocated home", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/var/lib/wraith",
      env: { WRAITH_HOME: "/var/lib/wraith/.wraith" },
      hasProjectDir: (directory) => directory === "/var/lib/wraith",
    });
    expect(paths.projectConfig).toBeUndefined();
  });

  test("without a probe it looks in the working directory only", () => {
    expect(resolveAppPaths({ ...linux, cwd: "/work/project/packages/core" }).projectRoot).toBe(
      "/work/project/packages/core",
    );
  });

  test("stops at the filesystem root instead of looping", () => {
    expect(findProjectRoot("/work/project", posix, () => false)).toBe("/work/project");
    expect(findProjectRoot("C:\\work\\project", win32, () => false)).toBe("C:\\work\\project");
  });

  test("a project directory at the root of a drive is still found", () => {
    expect(findProjectRoot("C:\\work", win32, (directory) => directory === "C:\\")).toBe("C:\\");
  });
});

describe("user paths", () => {
  test("everything lives in one directory in the home folder", () => {
    const paths = resolveAppPaths(linux);
    expect(paths.userDir).toBe("/home/dev/.wraith");
    expect(paths.userConfig).toBe("/home/dev/.wraith/config.json");
    expect(paths.userPrompt).toBe("/home/dev/.wraith/prompt.md");
    expect(paths.userCredentials).toBe("/home/dev/.wraith/credentials.json");
    expect(paths.cacheDir).toBe("/home/dev/.wraith/cache");
  });

  /**
   * The whole point of moving keys out of `.env` (§5.14): the project directory
   * is inside the workspace, and reads inside the workspace need no approval.
   * A credentials path that ever resolved under the project root would put the
   * key one `read_file` away from the model's transcript.
   */
  test("credentials never resolve inside the project", () => {
    for (const environment of [linux, windows]) {
      const paths = resolveAppPaths(environment);
      expect(paths.userCredentials.startsWith(paths.projectRoot)).toBe(false);
      expect(paths.userCredentials.startsWith(paths.userDir)).toBe(true);
    }
  });

  test("WRAITH_HOME moves the credentials file with everything else", () => {
    const paths = resolveAppPaths({ ...linux, env: { WRAITH_HOME: "/var/lib/wraith" } });
    expect(paths.userCredentials).toBe("/var/lib/wraith/credentials.json");
  });

  test("the same layout on windows, no AppData in sight", () => {
    const paths = resolveAppPaths(windows);
    expect(paths.userDir).toBe("C:\\Users\\dev\\.wraith");
    expect(paths.userConfig).toBe("C:\\Users\\dev\\.wraith\\config.json");
  });

  test("WRAITH_HOME relocates the whole root", () => {
    const paths = resolveAppPaths({ ...linux, env: { WRAITH_HOME: "/var/lib/wraith" } });
    expect(paths.userConfig).toBe("/var/lib/wraith/config.json");
    expect(paths.cacheDir).toBe("/var/lib/wraith/cache");
    expect(paths.projectSessionsDir).toBe("/var/lib/wraith/projects/-work-project/sessions");
  });
});

describe("data paths", () => {
  test("give every project its own directory, with sessions inside it", () => {
    const paths = resolveAppPaths(linux);
    expect(paths.projectsDir).toBe("/home/dev/.wraith/projects");
    expect(paths.projectDataDir).toBe("/home/dev/.wraith/projects/-work-project");
    expect(paths.projectSessionsDir).toBe("/home/dev/.wraith/projects/-work-project/sessions");
  });

  test("and the same on windows", () => {
    expect(resolveAppPaths(windows).projectSessionsDir).toBe(
      "C:\\Users\\dev\\.wraith\\projects\\C--work-project\\sessions",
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
