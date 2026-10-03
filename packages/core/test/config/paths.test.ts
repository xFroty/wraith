import { describe, expect, test } from "bun:test";
import { defineApp, envVar } from "../../src/app";
import {
  checkoutMeta,
  findProjectRoot,
  inCheckout,
  projectSlug,
  resolveAppPaths,
} from "../../src/config/paths";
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

/**
 * A disk made of a list and a map — everything `paths.ts` ever asks of one.
 * No real git: a checkout is a `.git` directory with a HEAD, a linked worktree
 * is three small files, and that is all the resolver reads either way.
 */
function disk(entries: { dirs?: string[]; files?: Record<string, string> }, separator = "/") {
  const dirs = new Set(entries.dirs ?? []);
  const files = entries.files ?? {};
  return {
    entryKind: (path: string) =>
      dirs.has(path) ? ("directory" as const) : path in files ? ("file" as const) : undefined,
    readFile: (path: string) => files[path] ?? null,
    hasProjectDir: (directory: string) => dirs.has(`${directory}${separator}.wraith`),
  };
}

function repository(root: string, extra: { dirs?: string[]; files?: Record<string, string> } = {}) {
  return {
    dirs: [`${root}/.git`, ...(extra.dirs ?? [])],
    files: { [`${root}/.git/HEAD`]: "ref: refs/heads/main\n", ...extra.files },
  };
}

/** What `git worktree add` writes: the link, the way home, and the pointer back. */
function linked(main: string, worktree: string, name = "wt"): Record<string, string> {
  const admin = `${main}/.git/worktrees/${name}`;
  return {
    [`${worktree}/.git`]: `gitdir: ${admin}\n`,
    [`${admin}/commondir`]: "../..\n",
    [`${admin}/gitdir`]: `${worktree}/.git\n`,
    [`${admin}/HEAD`]: "ref: refs/heads/feature\n",
  };
}

/**
 * Found by running the CLI, not by a test (§5.10). `.wraith/` exists only after
 * `config init`, so asking for nothing else made every subdirectory of a fresh
 * clone its own project, every worktree a stranger, and told the model there
 * was no repository at all.
 */
describe("git decides what the project is", () => {
  test("a repository nobody configured is one project from every subdirectory", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/work/project/packages/core",
      ...disk(repository("/work/project")),
    });

    expect(paths.projectRoot).toBe("/work/project");
    expect(paths.checkoutRoot).toBe("/work/project");
    expect(paths.repoRoot).toBe("/work/project");
    expect(paths.gitDir).toBe("/work/project/.git");
    expect(paths.projectSessionsDir).toBe("/home/dev/.wraith/projects/-work-project/sessions");
  });

  test("the search for settings stops at the checkout", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/work/project/src",
      // A `.wraith` above the repository is somebody else's.
      ...disk(repository("/work/project", { dirs: ["/work/.wraith"] })),
    });

    expect(paths.projectRoot).toBe("/work/project");
    expect(paths.projectConfig).toBe("/work/project/.wraith/config.json");
  });

  test("settings inside the checkout still win, and sessions stay with the repository", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/work/project/packages/app/src",
      ...disk(repository("/work/project", { dirs: ["/work/project/packages/app/.wraith"] })),
    });

    expect(paths.projectRoot).toBe("/work/project/packages/app");
    expect(paths.projectSessionsDir).toBe("/home/dev/.wraith/projects/-work-project/sessions");
  });

  test("a folder without git belongs to the repository around it; a nested repository is its own", () => {
    const outer = repository("/work", repository("/work/inner"));

    expect(resolveAppPaths({ ...linux, cwd: "/work/loose", ...disk(outer) }).repoRoot).toBe("/work");
    expect(resolveAppPaths({ ...linux, cwd: "/work/inner/src", ...disk(outer) }).repoRoot).toBe(
      "/work/inner",
    );
  });

  test("a `.git` directory with no HEAD is debris, not a repository", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: "/work/project/packages/core",
      ...disk(repository("/work/project", { dirs: ["/work/project/packages/.git"] })),
    });
    expect(paths.checkoutRoot).toBe("/work/project");
  });

  test("with a disk and no git, nothing changes", () => {
    const paths = resolveAppPaths({ ...linux, cwd: "/tmp/scratch", ...disk({}) });

    expect(paths.projectRoot).toBe("/tmp/scratch");
    expect(paths.checkoutRoot).toBe("/tmp/scratch");
    expect(paths.repoRoot).toBe("/tmp/scratch");
    expect(paths.gitDir).toBeUndefined();
  });

  test("the walk stops at its ceiling and answers with it", () => {
    expect(findProjectRoot("/work/project/a/b", posix, () => false, "/work/project")).toBe(
      "/work/project",
    );
  });

  /**
   * Dotfiles kept in git put a `.git` in the home directory, and then every
   * folder under it without a repository of its own would be one project — the
   * `~/.wraith` mistake again, entering through git.
   */
  test("a repository rooted at the home directory does not count", () => {
    const home = repository("/home/dev");
    const paths = resolveAppPaths({ ...linux, cwd: "/home/dev/scratch/thing", ...disk(home) });

    expect(paths.projectRoot).toBe("/home/dev/scratch/thing");
    expect(paths.gitDir).toBeUndefined();
    expect(paths.projectSessionsDir).toBe(
      "/home/dev/.wraith/projects/-home-dev-scratch-thing/sessions",
    );

    // Nor does a worktree of it carry the home directory's name around.
    const worktree = resolveAppPaths({
      ...linux,
      cwd: "/work/dotfiles-wt",
      ...disk({ ...home, files: { ...home.files, ...linked("/home/dev", "/work/dotfiles-wt") } }),
    });
    expect(worktree.repoRoot).toBe("/work/dotfiles-wt");
  });
});

describe("a linked worktree", () => {
  const main = "/work/project";
  const beside = "/work/project-feature";

  test("is its own checkout and the same repository", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: `${beside}/src`,
      ...disk(
        repository(main, {
          // `config.json` is committed, so both checkouts have the directory.
          dirs: [`${main}/.wraith`, `${beside}/.wraith`],
          files: linked(main, beside),
        }),
      ),
    });

    expect(paths.checkoutRoot).toBe(beside);
    expect(paths.repoRoot).toBe(main);
    // Its own HEAD, not the main checkout's: that one names another branch.
    expect(paths.gitDir).toBe(`${main}/.git/worktrees/wt`);
    expect(paths.projectSessionsDir).toBe("/home/dev/.wraith/projects/-work-project/sessions");
  });

  test("takes the team's files from its own branch and the personal one from the main checkout", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: beside,
      ...disk(
        repository(main, {
          dirs: [`${main}/.wraith`, `${beside}/.wraith`],
          files: linked(main, beside),
        }),
      ),
    });

    expect(paths.projectConfig).toBe(`${beside}/.wraith/config.json`);
    expect(paths.projectPrompt).toBe(`${beside}/.wraith/prompt.md`);
    // Git-ignored, so `git worktree add` never brought it along.
    expect(paths.projectLocalConfig).toBe(`${main}/.wraith/config.local.json`);
  });

  /**
   * This repository's own layout, and what the first run of the probe showed:
   * a worktree nested inside the main checkout, with no `.wraith` of its own,
   * walked up into the main checkout and reported *its* root and *its* branch.
   */
  test("nested inside the main checkout is still not the main checkout", () => {
    const nested = `${main}/.claude/worktrees/fix`;
    const paths = resolveAppPaths({
      ...linux,
      cwd: nested,
      ...disk(repository(main, { dirs: [`${main}/.wraith`], files: linked(main, nested, "fix") })),
    });

    expect(paths.projectRoot).toBe(nested);
    expect(paths.gitDir).toBe(`${main}/.git/worktrees/fix`);
    expect(paths.repoRoot).toBe(main);
    expect(paths.projectLocalConfig).toBe(`${main}/.wraith/config.local.json`);
  });

  test("keeps a nested settings directory's place when reaching for the personal file", () => {
    const paths = resolveAppPaths({
      ...linux,
      cwd: `${beside}/packages/app`,
      ...disk(
        repository(main, { dirs: [`${beside}/packages/app/.wraith`], files: linked(main, beside) }),
      ),
    });
    expect(paths.projectLocalConfig).toBe(`${main}/packages/app/.wraith/config.local.json`);
  });

  test("is followed through relative links too", () => {
    // `worktree.useRelativePaths`: both pointers relative to the file holding them.
    const admin = `${main}/.git/worktrees/wt`;
    const paths = resolveAppPaths({
      ...linux,
      cwd: beside,
      ...disk(
        repository(main, {
          files: {
            [`${beside}/.git`]: "gitdir: ../project/.git/worktrees/wt\n",
            [`${admin}/commondir`]: "../..\n",
            [`${admin}/gitdir`]: "../../../../project-feature/.git\n",
          },
        }),
      ),
    });
    expect(paths.repoRoot).toBe(main);
  });

  test("on windows, through the forward slashes git writes and whatever the case", () => {
    const admin = "C:\\work\\project\\.git\\worktrees\\wt";
    const paths = resolveAppPaths({
      ...windows,
      cwd: "C:\\work\\project-feature\\src",
      ...disk(
        {
          dirs: ["C:\\work\\project\\.git"],
          files: {
            "C:\\work\\project\\.git\\HEAD": "ref: refs/heads/main\n",
            "C:\\work\\project-feature\\.git": "gitdir: C:/work/project/.git/worktrees/wt\n",
            [`${admin}\\commondir`]: "../..\n",
            [`${admin}\\gitdir`]: "C:/Work/Project-Feature/.git\n",
          },
        },
        "\\",
      ),
    });

    expect(paths.checkoutRoot).toBe("C:\\work\\project-feature");
    expect(paths.repoRoot).toBe("C:\\work\\project");
    expect(paths.projectSessionsDir).toBe(
      "C:\\Users\\dev\\.wraith\\projects\\C--work-project\\sessions",
    );
  });

  /**
   * The reason for the proof (§5.10). Trust is keyed by the repository, so a
   * folder that could *claim* to be a worktree of one would borrow its trust —
   * and an unpacked archive can carry any `.git` file it likes. What it cannot
   * write is the pointer back, inside the other repository's `.git`.
   */
  test("that only claims a repository stays a stranger", () => {
    const forged = "/tmp/unpacked";
    const paths = resolveAppPaths({
      ...linux,
      cwd: forged,
      ...disk(
        repository(main, {
          files: {
            ...linked(main, beside),
            // Aimed at a real worktree's entry, whose pointer back names that worktree.
            [`${forged}/.git`]: `gitdir: ${main}/.git/worktrees/wt\n`,
          },
        }),
      ),
    });

    expect(paths.checkoutRoot).toBe(forged);
    expect(paths.repoRoot).toBe(forged);
    expect(paths.projectLocalConfig).toBe(`${forged}/.wraith/config.local.json`);
    expect(paths.projectSessionsDir).toBe("/home/dev/.wraith/projects/-tmp-unpacked/sessions");
  });

  test("whose links do not add up is its own repository", () => {
    const admin = `${main}/.git/worktrees/wt`;
    const broken: Record<string, string>[] = [
      // No way home recorded at all.
      { [`${beside}/.git`]: `gitdir: ${admin}\n`, [`${admin}/gitdir`]: `${beside}/.git\n` },
      // A way home that leads somewhere else.
      { ...linked(main, beside), [`${admin}/commondir`]: "../../../elsewhere\n" },
      // Not a `gitdir:` file.
      { [`${beside}/.git`]: "nonsense\n" },
    ];

    for (const files of broken) {
      const paths = resolveAppPaths({ ...linux, cwd: beside, ...disk(repository(main, { files })) });
      expect(paths.repoRoot).toBe(beside);
    }
  });

  test("a submodule and a worktree of a bare repository stay their own", () => {
    const submodule = resolveAppPaths({
      ...linux,
      cwd: "/work/project/vendor/lib",
      ...disk(
        repository(main, {
          files: { "/work/project/vendor/lib/.git": "gitdir: ../../.git/modules/lib\n" },
        }),
      ),
    });
    expect(submodule.checkoutRoot).toBe("/work/project/vendor/lib");
    expect(submodule.repoRoot).toBe("/work/project/vendor/lib");
    expect(submodule.gitDir).toBe("/work/project/.git/modules/lib");

    const bare = "/srv/project.git/worktrees/wt";
    const fromBare = resolveAppPaths({
      ...linux,
      cwd: "/work/checkout",
      ...disk({
        files: {
          "/work/checkout/.git": `gitdir: ${bare}\n`,
          [`${bare}/commondir`]: "../..\n",
          [`${bare}/gitdir`]: "/work/checkout/.git\n",
          "/srv/project.git/HEAD": "ref: refs/heads/main\n",
        },
      }),
    });
    expect(fromBare.repoRoot).toBe("/work/checkout");
  });
});

/**
 * The rule `--continue` runs on, kept beside the definition of a checkout so no
 * host writes it a second time and gets one of its three details wrong (§5.7).
 */
describe("which sessions belong to a checkout", () => {
  const main = { checkoutRoot: "/work/project", repoRoot: "/work/project" };
  const worktree = { checkoutRoot: "/work/project-feature", repoRoot: "/work/project" };

  test("the one it was started in, and no other", () => {
    const here = { checkout: "/work/project-feature" };
    expect(inCheckout(here, worktree, "linux")).toBe(true);
    expect(inCheckout(here, main, "linux")).toBe(false);
  });

  test("a session from before this was recorded belongs to the main checkout", () => {
    expect(inCheckout({}, main, "linux")).toBe(true);
    expect(inCheckout({}, worktree, "linux")).toBe(false);
  });

  test("on windows the same path in another case is the same checkout", () => {
    const place = { checkoutRoot: "C:\\Work\\Project", repoRoot: "C:\\Work\\Project" };
    expect(inCheckout({ checkout: "c:\\work\\project" }, place, "win32")).toBe(true);
    expect(inCheckout({ checkout: "/work/Project" }, main, "linux")).toBe(false);
  });

  test("what a new session records is what the question later reads", () => {
    expect(inCheckout(checkoutMeta(worktree), worktree, "linux")).toBe(true);
    expect(checkoutMeta(worktree)).toEqual({ checkout: "/work/project-feature" });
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
