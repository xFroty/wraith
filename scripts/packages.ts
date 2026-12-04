#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { build } from "tsdown";
import { restoreSnapshot, writeSnapshot } from "./snapshot";

/**
 * Builds the packages published to npm, into `.packages/`: for each one a
 * directory holding compiled JavaScript, bundled declarations, its README, the
 * licence and a manifest written for the registry, then a tarball of it.
 *
 * **The source manifests stay as they are.** In the workspace every package
 * exports its TypeScript, so tests and the typecheck need no build. Node will
 * not run TypeScript from `node_modules`, so what is published points at
 * `dist/` instead; writing that manifest here, rather than swapping a field in
 * place, leaves nothing to restore. The source manifests keep `private: true`,
 * so a `npm publish` from the wrong directory refuses.
 *
 * **One version for everything**, the root manifest's, and each package
 * depends on exactly that version of the others, as the binary does.
 *
 * **The TypeScript sources ship too**, under `src/`, with source maps for the
 * JavaScript and the declarations pointing into them: "go to definition" in an
 * editor, a stack trace under `--enable-source-maps` and an agent reading
 * `node_modules` all land on the code as written, not on the bundle.
 */

const repoRoot = resolve(import.meta.dir, "..");
const outRoot = join(repoRoot, ".packages");

/** Published, in an order where each one's dependencies come first. */
export const PUBLISHED = ["packages/core", "packages/testing", "packages/agents"] as const;

/** The oldest Node the packages are run on in the smoke test. */
const NODE_ENGINE = ">=22";

interface SourceManifest {
  name: string;
  description?: string;
  sideEffects?: boolean;
  exports: Record<string, string>;
  dependencies?: Record<string, string>;
}

interface RootManifest {
  version: string;
  license: string;
  repository: { type: string; url: string };
  homepage: string;
}

function log(message: string): void {
  process.stdout.write(`${message}\n`);
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** `./providers/openrouter` → `providers/openrouter`; `.` → `index`. */
function entryName(subpath: string): string {
  return subpath === "." ? "index" : subpath.replace(/^\.\//, "");
}

/** The manifest the registry gets: the source's identity, pointing at `dist/`. */
export function publishedManifest(
  source: SourceManifest,
  root: RootManifest,
  directory: string,
  version: string,
): Record<string, unknown> {
  if (source.description === undefined || source.description === "") {
    throw new Error(`${source.name} has no description; npm shows it on the package's page.`);
  }
  const exports = Object.fromEntries(
    Object.keys(source.exports).map((subpath) => {
      const name = entryName(subpath);
      return [subpath, { types: `./dist/${name}.d.mts`, default: `./dist/${name}.mjs` }];
    }),
  );
  const dependencies = Object.fromEntries(
    Object.entries(source.dependencies ?? {}).map(([name, range]) => [
      name,
      range.startsWith("workspace:") ? version : range,
    ]),
  );
  return {
    name: source.name,
    version,
    description: source.description,
    license: root.license,
    repository: { ...root.repository, directory },
    homepage: root.homepage,
    type: "module",
    ...(source.sideEffects === undefined ? {} : { sideEffects: source.sideEffects }),
    exports,
    files: ["dist", "src"],
    engines: { node: NODE_ENGINE },
    dependencies,
  };
}

/**
 * tsdown writes each map's sources relative to where it built, which points
 * back into the repository. Repointed at the copy of `src/` shipped beside
 * `dist/`; the sources' text is dropped from the maps, since `src/` holds it.
 */
export function relinkSourceMaps(distDir: string, packageDir: string, staged: string): number {
  const sourceRoot = join(packageDir, "src") + sep;
  let maps = 0;
  for (const entry of readdirSync(distDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".map")) continue;
    const file = join(entry.parentPath, entry.name);
    const map = JSON.parse(readFileSync(file, "utf8")) as { sources: string[]; sourcesContent?: unknown };
    map.sources = map.sources.map((source) => {
      const absolute = resolve(dirname(file), source);
      if (!absolute.startsWith(sourceRoot)) {
        throw new Error(`${relative(staged, file)} maps to ${source}, outside the package's src/.`);
      }
      return relative(dirname(file), join(staged, relative(packageDir, absolute))).split(sep).join("/");
    });
    delete map.sourcesContent;
    writeFileSync(file, JSON.stringify(map), "utf8");
    maps += 1;
  }
  if (maps === 0) throw new Error(`no source maps in ${distDir}`);
  return maps;
}

async function stage(directory: string, root: RootManifest, version: string): Promise<string> {
  const packageDir = join(repoRoot, directory);
  const source = readJson<SourceManifest>(join(packageDir, "package.json"));
  const staged = join(outRoot, directory.split("/").at(-1) ?? directory);
  const readme = join(packageDir, "README.md");
  if (!existsSync(readme)) throw new Error(`${source.name} has no README.md; npm shows it as the package's page.`);

  log(`\n${source.name}@${version}`);
  await build({
    cwd: packageDir,
    entry: Object.fromEntries(
      Object.entries(source.exports).map(([subpath, file]) => [entryName(subpath), file]),
    ),
    outDir: join(staged, "dist"),
    format: "esm",
    platform: "node",
    sourcemap: true,
    dts: { sourcemap: true },
    clean: true,
    // What `CORE_VERSION` reads: the identifier, not the constant, as for the binary.
    define: { WRAITH_VERSION: JSON.stringify(version) },
    logLevel: "warn",
  });

  cpSync(join(packageDir, "src"), join(staged, "src"), { recursive: true });
  relinkSourceMaps(join(staged, "dist"), packageDir, staged);

  writeFileSync(
    join(staged, "package.json"),
    `${JSON.stringify(publishedManifest(source, root, directory, version), null, 2)}\n`,
    "utf8",
  );
  copyFileSync(readme, join(staged, "README.md"));
  copyFileSync(join(repoRoot, "LICENSE"), join(staged, "LICENSE"));

  const packed = spawnSync("npm", ["pack", "--pack-destination", outRoot, "--silent"], {
    cwd: staged,
    encoding: "utf8",
  });
  if (packed.status !== 0) throw new Error(`npm pack failed for ${source.name}:\n${packed.stderr}`);
  const tarball = join(outRoot, packed.stdout.trim().split("\n").at(-1) ?? "");
  log(`  ${tarball}`);
  return tarball;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      version: { type: "string" },
      "no-snapshot": { type: "boolean" },
    },
    strict: true,
  });

  const root = readJson<RootManifest>(join(repoRoot, "package.json"));
  const version = values.version ?? root.version;
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) throw new Error(`"${version}" is not a version npm takes.`);

  rmSync(outRoot, { recursive: true, force: true });
  mkdirSync(outRoot, { recursive: true });
  try {
    if (values["no-snapshot"] !== true) await writeSnapshot(log);
    const tarballs: string[] = [];
    for (const directory of PUBLISHED) tarballs.push(await stage(directory, root, version));
    writeFileSync(join(outRoot, "tarballs.txt"), `${tarballs.join("\n")}\n`, "utf8");
  } finally {
    // A build leaves no diff behind, whether it succeeded or not.
    restoreSnapshot();
  }
  log("\ndone");
  return 0;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
