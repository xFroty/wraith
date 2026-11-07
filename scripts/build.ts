#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseModelIndex } from "../packages/core/src/providers/models-dev";

/**
 * Builds the binaries.
 *
 * Three things happen here and only one of them is `bun build`.
 *
 * **Ripgrep is fetched before compiling, not after.** The asset import in
 * `apps/cli/src/ripgrep.ts` is static — the bundler has to see a real file at a
 * fixed path when it runs, and a path chosen at runtime does not bundle at all.
 * So the loop is: fetch the right `rg` for this target, put it at
 * `src/vendor/rg`, *then* compile. Getting that order wrong is silent: the
 * build succeeds and the binary simply has no ripgrep in it.
 *
 * **The version arrives through `--define`.** `CORE_VERSION` reads a free
 * identifier for exactly this reason; a constant would not be substituted.
 *
 * **The snapshot is generated, never committed.** A catalog rotting in git is
 * worse than none, and a build without a network must not fail over a floor
 * that is optional by design.
 *
 * Everything this script writes into the source tree is put back afterwards,
 * so a build leaves no diff behind.
 */

const repoRoot = resolve(import.meta.dir, "..");
const entrypoint = join(repoRoot, "apps", "cli", "src", "main.ts");
const vendorFile = join(repoRoot, "apps", "cli", "src", "vendor", "rg");
const snapshotFile = join(repoRoot, "packages", "core", "src", "snapshot", "data.json");
const downloadCache = join(repoRoot, ".build-cache", "ripgrep");

/**
 * Pinned, not "latest": we are sealing somebody else's executable into ours,
 * and a moving version turns a reproducible artifact into a lottery. Verified
 * against the release page — all six assets and their `.sha256` files exist.
 */
const RIPGREP_VERSION = "15.2.0";
const RIPGREP_BASE = "https://github.com/BurntSushi/ripgrep/releases/download";

const MODELS_ENDPOINT = "https://models.dev/models.json";

/**
 * What the two generated files look like when nobody is building.
 *
 * Held as constants rather than read off disk first, and that is not tidiness:
 * the first version read the file it was about to overwrite and wrote it back
 * afterwards, so a build started while a previous one had been interrupted
 * "restored" a 4 MB executable into the source tree — which then survived every
 * later build, because each one faithfully put back what it found. `git status`
 * caught it; nothing else would have, until the commit.
 *
 * `RIPGREP_PLACEHOLDER` must stay the first line: `apps/cli/src/ripgrep.ts`
 * recognises a checkout by it, and a test asserts the two agree.
 */
const RIPGREP_PLACEHOLDER = "wraith:no-bundled-ripgrep";

const VENDOR_PLACEHOLDER = `${RIPGREP_PLACEHOLDER}
This file is a placeholder. \`scripts/build.ts\` replaces it with a real ripgrep
executable for the target being compiled, then puts this file back.

It is committed, and must stay committed, because \`import … with { type: "file" }\`
is resolved at compile time: a path that does not exist is a build error, and a
dynamic one does not bundle at all. Running from source therefore sees
this text, recognises the marker on the first line, and reports no bundled copy.
`;

const SNAPSHOT_STUB = `{
  "fetchedAt": "",
  "byModel": {}
}
`;

interface Target {
  /** What `bun build --target` takes. */
  target: string;
  /** The ripgrep release triple. Four Linux targets share two binaries. */
  ripgrep: string;
  archive: "zip" | "tar.gz";
  windows: boolean;
}

/**
 * Eight, not five. The musl variants are Alpine, which is most container
 * images — without them the first user with a Dockerfile gets a binary that
 * will not start and it looks like our bug rather than a missing target.
 *
 * For x86_64 Linux there is no gnu build at all, only musl; the static musl
 * binary runs on glibc too, so four Linux targets need two downloads.
 */
const TARGETS: Target[] = [
  { target: "bun-windows-x64", ripgrep: "x86_64-pc-windows-msvc", archive: "zip", windows: true },
  {
    target: "bun-windows-arm64",
    ripgrep: "aarch64-pc-windows-msvc",
    archive: "zip",
    windows: true,
  },
  {
    target: "bun-linux-x64",
    ripgrep: "x86_64-unknown-linux-musl",
    archive: "tar.gz",
    windows: false,
  },
  {
    target: "bun-linux-x64-musl",
    ripgrep: "x86_64-unknown-linux-musl",
    archive: "tar.gz",
    windows: false,
  },
  {
    target: "bun-linux-arm64",
    ripgrep: "aarch64-unknown-linux-musl",
    archive: "tar.gz",
    windows: false,
  },
  {
    target: "bun-linux-arm64-musl",
    ripgrep: "aarch64-unknown-linux-musl",
    archive: "tar.gz",
    windows: false,
  },
  {
    target: "bun-darwin-x64",
    ripgrep: "x86_64-apple-darwin",
    archive: "tar.gz",
    windows: false,
  },
  {
    target: "bun-darwin-arm64",
    ripgrep: "aarch64-apple-darwin",
    archive: "tar.gz",
    windows: false,
  },
];

function hostTarget(): Target {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "x64" : "arm64";
  const found = TARGETS.find((entry) => entry.target === `bun-${platform}-${arch}`);
  if (found === undefined) throw new Error(`No build target for ${platform}-${arch}.`);
  return found;
}

/** `bun-windows-x64` → `windows-x64`; what the artifact is named after. */
function suffixOf(target: Target): string {
  return `${target.target.replace(/^bun-/, "")}${target.windows ? ".exe" : ""}`;
}

function log(message: string): void {
  process.stdout.write(`${message}\n`);
}

function run(command: string, args: string[]): Promise<number> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd: repoRoot, stdio: "inherit" });
    child.on("error", fail);
    child.on("close", (code) => done(code ?? 1));
  });
}

/** Quiet variant, for the extractors we try in turn. */
function tryRun(command: string, args: string[], cwd: string = repoRoot): Promise<boolean> {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, stdio: "ignore" });
    child.on("error", () => done(false));
    child.on("close", (code) => done(code === 0));
  });
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`GET ${url} → ${String(response.status)}. Is the pinned version right?`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Every ripgrep asset ships a `.sha256` beside it, so checking it is free — and
 * this is the one moment in the build where the supply chain matters, because
 * the result is a foreign executable inside ours. A missing checksum is a
 * refusal, not a warning.
 */
async function fetchArchive(target: Target): Promise<string> {
  const name = `ripgrep-${RIPGREP_VERSION}-${target.ripgrep}.${target.archive}`;
  const cached = join(downloadCache, name);
  if (existsSync(cached)) return cached;

  const url = `${RIPGREP_BASE}/${RIPGREP_VERSION}/${name}`;
  log(`  fetching ${name}`);
  const [archive, checksum] = await Promise.all([download(url), download(`${url}.sha256`)]);

  const expected = /[0-9a-f]{64}/.exec(checksum.toString("utf8"))?.[0];
  if (expected === undefined) throw new Error(`No sha256 in ${url}.sha256`);

  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) {
    throw new Error(`Checksum mismatch for ${name}: expected ${expected}, got ${actual}.`);
  }

  mkdirSync(downloadCache, { recursive: true });
  writeFileSync(cached, archive);
  return cached;
}

/**
 * `tar` reads both formats where it is bsdtar (Windows 10+, macOS), and GNU tar
 * on Linux reads only the tarballs — so zip falls back to `unzip`, which every
 * CI image has. Two system tools, no new dependency; the instinct to reach for
 * an npm archive library is unnecessary here.
 *
 * The archive is copied next to where it is unpacked and named on the command
 * line by its bare filename, which looks like a detour and is not: GNU tar
 * reads `H:\path\x.tar.gz` as a *remote host* — `tar: Cannot connect to H:` —
 * because anything with a colon before the slash is `host:path` to it. Passing
 * a relative name from the right working directory sidesteps that for both tars
 * on all three platforms, which `--force-local` would not: bsdtar rejects the
 * flag outright.
 */
async function extract(archive: string, into: string): Promise<void> {
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into, { recursive: true });

  const name = basename(archive);
  copyFileSync(archive, join(into, name));

  if (await tryRun("tar", ["-xf", name], into)) return;
  if (name.endsWith(".zip") && (await tryRun("unzip", ["-q", name], into))) return;

  throw new Error(`Could not extract ${name} with either tar or unzip.`);
}

function findRipgrep(directory: string): string {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      const found = findRipgrep(full);
      if (found !== "") return found;
    } else if (entry.name === "rg" || entry.name === "rg.exe") {
      return full;
    }
  }
  return "";
}

async function placeRipgrep(target: Target): Promise<void> {
  const archive = await fetchArchive(target);
  const unpacked = join(downloadCache, `unpacked-${target.ripgrep}`);
  await extract(archive, unpacked);

  const binary = findRipgrep(unpacked);
  if (binary === "") throw new Error(`No rg binary inside ${archive}.`);

  copyFileSync(binary, vendorFile);
  log(`  vendored rg ${RIPGREP_VERSION} (${String(statSync(binary).size)} bytes)`);
}

/**
 * The build's own copy of the catalog.
 *
 * `models.json` is the by-model view — 289 KB against the 4.3 MB of the
 * provider-keyed one — and it is projected by the same `toModelInfo` the
 * runtime uses, through `parseModelIndex`. Writing a second projection here is
 * the obvious move and the wrong one: the two would drift, and the drift would
 * be invisible, because a snapshot only ever applies when there is nothing to
 * check it against.
 */
async function writeSnapshot(): Promise<boolean> {
  try {
    const response = await fetch(MODELS_ENDPOINT, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`status ${String(response.status)}`);

    const index = parseModelIndex(await response.json());
    const models = Object.keys(index.byModel).length;
    if (models === 0) throw new Error("no models in the payload");

    writeFileSync(
      snapshotFile,
      `${JSON.stringify(
        { fetchedAt: new Date().toISOString().slice(0, 10), byModel: index.byModel },
        null,
        2,
      )}\n`,
      "utf8",
    );
    log(`snapshot: ${String(models)} models`);
    return true;
  } catch (error) {
    // Optional by design: a floor is not worth failing a release over, and a
    // build machine without a network is a normal thing.
    log(`snapshot: skipped (${error instanceof Error ? error.message : String(error)})`);
    return false;
  }
}

async function compile(
  target: Target,
  options: { version: string; outDir: string; single: boolean; bytecode: boolean },
): Promise<void> {
  const name = options.single
    ? `wraith${target.windows ? ".exe" : ""}`
    : `wraith-${suffixOf(target)}`;
  const outfile = join(options.outDir, name);

  const args = [
    "build",
    entrypoint,
    "--compile",
    "--minify",
    ...(options.bytecode ? ["--bytecode"] : []),
    `--target=${target.target}`,
    "--outfile",
    outfile,
    // Both default to on, and both read the directory the binary is started
    // in: a cloned repository would run its preload and set our proxy.
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-dotenv",
    "--define",
    `WRAITH_VERSION=${JSON.stringify(options.version)}`,
    "--define",
    `WRAITH_RIPGREP_VERSION=${JSON.stringify(RIPGREP_VERSION)}`,
    // Ink guards two top-level awaits and its `react-devtools-core` import
    // behind DEV, and the bundler walks a branch it cannot know is dead.
    // Folding the constant lets minification delete all three, which is what
    // keeps a package nobody installed out of the module graph. Without it the
    // build either fails to resolve it or — with `--external` — produces a
    // binary that dies on every invocation, `--version` included (measured).
    "--define",
    'process.env.DEV="false"',
    // React ships a development build unless this is folded away, and the
    // reconciler is the hottest thing in the TUI.
    "--define",
    'process.env.NODE_ENV="production"',
  ];

  // Bun sets file metadata only when it compiles on Windows; elsewhere the flags fail the build.
  if (target.windows && process.platform !== "win32") {
    log(`${name}: no file metadata (title, version), which only a Windows host can write`);
  } else if (target.windows) {
    // No --windows-icon: there is no .ico in the repository. Deliberately
    // skipped rather than overlooked. --windows-hide-console is wrong
    // for a CLI and is not used.
    args.push(
      "--windows-title",
      "Wraith",
      "--windows-publisher",
      "Wraith",
      "--windows-description",
      "Wraith — universal AI agent",
      "--windows-version",
      options.version,
    );
  }

  log(`building ${name}`);
  const code = await run("bun", args);
  if (code !== 0) throw new Error(`bun build failed for ${target.target} (exit ${String(code)})`);
}

function selectTargets(requested: string | undefined): Target[] {
  if (requested === undefined || requested === "host") return [hostTarget()];
  if (requested === "all") return TARGETS;

  return requested.split(",").map((name) => {
    const found = TARGETS.find((entry) => entry.target === name || suffixOf(entry) === name);
    if (found === undefined) {
      throw new Error(
        `Unknown target "${name}". Known: ${TARGETS.map((entry) => entry.target).join(", ")}`,
      );
    }
    return found;
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      targets: { type: "string" },
      out: { type: "string" },
      version: { type: "string" },
      "no-ripgrep": { type: "boolean" },
      "no-snapshot": { type: "boolean" },
      bytecode: { type: "boolean" },
    },
    strict: true,
  });

  const packageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    version?: string;
  };
  const version = values.version ?? packageJson.version ?? "0.0.0";
  const outDir = resolve(repoRoot, values.out ?? "bin");
  const targets = selectTargets(values.targets);

  mkdirSync(outDir, { recursive: true });

  log(`wraith ${version} → ${outDir}`);

  // An interrupted build leaves a vendored executable behind, and the next run
  // has no way to tell that from a checkout. Saying so beats guessing.
  if (!readFileSync(vendorFile, "utf8").startsWith(RIPGREP_PLACEHOLDER)) {
    log("note: src/vendor/rg held a binary from an earlier build; it will be restored.");
  }

  try {
    if (values["no-snapshot"] !== true) await writeSnapshot();

    for (const target of targets) {
      log(`\n${target.target}`);
      if (values["no-ripgrep"] === true) {
        log("  ripgrep: skipped, the binary will fall back to PATH");
      } else {
        await placeRipgrep(target);
      }

      await compile(target, {
        version,
        outDir,
        single: targets.length === 1 && values.targets === undefined,
        // Off by default, and the flag is opt-in rather than opt-out
        // because it cannot currently succeed: `--bytecode` rejects top-level
        // await, and `yoga-layout` — which Ink hard-depends on — awaits its
        // WebAssembly at module scope. That one is not behind a flag the way
        // Ink's own two are, so no define can fold it away. Measured on Bun
        // 1.4.0 the loss is ~11 ms of a ~260 ms start, and the binary comes out
        // 6.4 MB *smaller*, so this is a cheap fallback rather than a wound.
        // Keep the flag: a future yoga or Bun may lift the limit.
        bytecode: values.bytecode === true,
      });
    }
  } finally {
    // A build must not leave a foreign executable and a 289 KB catalog sitting
    // in the source tree, whether it succeeded or not — and it restores what it
    // knows the files should be, never what it happened to find there.
    writeFileSync(vendorFile, VENDOR_PLACEHOLDER, "utf8");
    // The copied ripgrep made the file executable, and writing keeps the mode: git saw 100755.
    chmodSync(vendorFile, 0o644);
    writeFileSync(snapshotFile, SNAPSHOT_STUB, "utf8");
  }

  log("\ndone");
  return 0;
}

// No top-level await: `--compile --bytecode` rejects a module that has one, and
// this script is the reason that limit is known.
main().then(
  (code) => {
    process.exit(code);
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
