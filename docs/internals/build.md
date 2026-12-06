# Building the binary

`scripts/build.ts` compiles `apps/cli/src/main.ts` with `bun build --compile` into a single
executable for eight targets: Windows x64 and arm64, Linux x64 and arm64 (glibc and musl),
macOS x64 and arm64. The musl targets are Alpine, which is most container images; without them
the first Docker user gets a binary that does not start, and it looks like our bug.

```bash
bun run build                          # this platform → bin/wraith[.exe]
bun scripts/build.ts --targets all     # all eight → bin/wraith-<target>
bun scripts/build.ts --no-ripgrep      # skip downloading rg; the binary falls back to PATH
bun scripts/build.ts --no-snapshot     # no network for the model catalog snapshot
bun scripts/build.ts --bytecode        # opt-in, see below
```

## Flags that carry weight

- **`--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`.** By default a compiled
  Bun binary reads `.env` and `bunfig.toml` from the working directory. A repository's
  `bunfig.toml` ran its `preload` inside the binary, and a `.env` with `HTTPS_PROXY` routed
  traffic through a proxy — both before the trust question.
- **Two `--define`s are requirements, not tuning.** `process.env.NODE_ENV="production"`: without
  it the development build of `react-reconciler`, with assertions, ships in the hottest code of
  the TUI. `process.env.DEV="false"` is passed for order but does nothing: Ink reads
  `process.env['DEV']`, and the bracket form is not folded.
- **`react-devtools-core` is replaced by an empty module** (`apps/tui/vendor/`). Ink imports it
  only from a dead branch, but the bundler follows the edge anyway. The real package would put a
  websocket client in the binary; `--external react-devtools-core` builds a binary that dies on
  every start, `wraith --version` included.
- **The version is injected with `--define`.** `--define` replaces an identifier, not a module's
  exported constant, so the shape is:

  ```ts
  declare const WRAITH_VERSION: string | undefined;
  export const CORE_VERSION = typeof WRAITH_VERSION === "string" ? WRAITH_VERSION : "0.0.0-dev";
  ```

  Running from source says `0.0.0-dev`. A test checks the binary does not, because this breaks
  silently. A Windows binary built on Windows carries the same value in its file metadata; one
  cross-compiled elsewhere, as CI does, has none, because Bun refuses the metadata flags off
  Windows, and the build says so.
- **`--bytecode` is opt-in.** It cannot compile with the TUI in the graph: `yoga-layout`, which
  Ink depends on, loads WebAssembly with a top-level `await` that sits behind no flag (and
  `--bytecode` rejects top-level await even with `--compile`). It bought about 11 ms of a ~260 ms
  start and cost several megabytes; most start time is process creation and mapping the image.
  The flag stays because a newer yoga or Bun may unblock it. The entry point avoids top-level
  `await` (`main().then(...)`) for the same reason.
- No `--windows-icon` yet (there is no `.ico`), and no `--windows-hide-console` (it is a CLI).

## Assets inside the binary

- **Assets in `apps/*` are imported** (`import prompt from "./prompts/system.md" with { type:
  "file" }`), never read relative to `__dirname`, which does not exist in the binary. A lenient
  read that swallowed the error once made the binary start without its product prompt; a
  missing built-in prompt now throws, and `binary.e2e.test.ts` asserts the prompt in the
  **request body** sent by the compiled binary — the only place the difference shows.
- **`import.meta.dir` does not tell you whether you are the binary.** In the entry module it is
  the virtual root; in every imported module the bundler rewrites it back to the source
  directory. `Bun.embeddedFiles.length` is a runtime value and does not lie.
- The virtual filesystem's prefix differs between platforms; do not depend on its shape.

## ripgrep

`rg` is downloaded per target (a pinned version, checked against its `.sha256`) and embedded.
A file in the binary's virtual filesystem can be read but not executed, so it is unpacked to
`~/.wraith/cache/bin/` on first use (`core/src/tools/fs/ripgrep.ts`), with `+x` on POSIX.

- **Unpack with `readFile` and write, never `copyFile`**: `copyFile` cannot read from the
  virtual filesystem. When it failed, the `PATH` fallback silently took over and `doctor` said
  "from PATH" about a binary carrying its own copy.
- Archives are extracted with the system `tar`, given **relative** paths with a `cwd`: GNU tar
  reads a drive path such as `C:\…` as a remote host, and `--force-local` breaks bsdtar.

## The source tree stays clean

The build overwrites `apps/cli/src/vendor/rg`, `packages/core/src/snapshot/data.json` and the
table files in `packages/core/src/snapshot/tables/` and, in
`finally`, restores **its own constants**, not what it found on disk. The first version restored
what it read, so an interrupted build left a 4 MB executable in the repository and every later
build faithfully "restored" it. After a build `git status` must be clean; CI checks it with
`git diff --exit-code`, locally `apps/cli/test/ripgrep.test.ts` does.

## CI

`.github/workflows/ci.yml`: tests and typecheck; a job building all eight targets; and a smoke
job on Linux, Windows and macOS that runs the downloaded artifact **without `setup-bun`** —
otherwise "runs without Bun" is claimed, not checked. The other five targets ride on trust in
cross-compilation, which is a deliberate limit. A binary cross-compiled for Apple Silicon has no
signature and the kernel refuses to run it, so the smoke job signs it ad hoc
(`codesign --force --sign -`); a release needs a real identity with JIT entitlements.

## npm packages

`@wraith-ai/core`, `@wraith-ai/agents` and `@wraith-ai/testing` are published; `ui-kit` and the
apps are not. `bun run packages` builds each into `.packages/<name>/` with tsdown and packs a
tarball; `bun scripts/check-packages.ts` installs the tarballs into an empty project and uses them
from plain Node.

- **In the workspace a package exports its TypeScript; on npm, `dist/`.** Node does not run
  TypeScript from `node_modules`, and the relative imports have no extensions. The script writes
  the published manifest into the staging directory instead of editing the source one, so
  nothing needs restoring and tests run without a build. The source manifests keep `private:
  true`: `npm publish` from a package directory refuses.
- **One version**, the root manifest's, for the packages and the binary. `workspace:*` becomes
  that exact version.
- **The declarations are bundled**, one file per entry. Emitted file by file they keep imports
  without extensions, which a consumer on `module: nodenext` cannot resolve.
- **`src/` ships beside `dist/`**, with source maps for the JavaScript and the declarations.
  Go to definition, a stack trace under `--enable-source-maps` and an agent reading
  `node_modules` reach the TypeScript as written. tsdown writes the maps' paths relative to the
  repository; the script repoints them at the shipped `src/` and fails on a source outside it.
- **The Node check is not part of `bun test`**: it installs dependencies from the registry, and
  the suite never touches the network. Bun runs the workspace from source, so nothing else checks
  what Node gets.

## Releasing

A tag `v<version>` equal to the root manifest's version runs `.github/workflows/release.yml`:
tests, the eight binaries, the packages and their Node check; a macOS job signs the two macOS
binaries ad hoc; then `npm stage publish` of each tarball and a GitHub release carrying the
binaries.

- **npm is reached by trusted publishing (OIDC)**: no npm token is stored anywhere, and each
  version carries provenance. npm lets a package trust a workflow only once the package exists,
  so a package's first version is published by hand from `.packages/`; the workflow skips a
  version already published.
- **The workflow stages; a maintainer releases.** Each package's trusted publisher allows only
  `npm stage publish`, so a version is installable only once someone approves it with 2FA, on
  npmjs.com (Staged Packages) or with `npm stage approve <id>`: core first, then testing and
  agents, which depend on that exact version. A stolen workflow run can stage, never release. A
  re-run fails on a version that is staged and not yet approved; approve or reject it first.
- **Provenance checks `repository.url`** against the repository the workflow ran in: moving the
  repository to another owner changes the root manifest too.
- **An ad-hoc signature only lets the macOS binaries start.** Without a Developer ID and
  notarisation, a copy downloaded in a browser is quarantined, and the user removes the flag
  (`xattr -d com.apple.quarantine`).
