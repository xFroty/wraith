# Configuration, project trust and API keys

## Three hosts, three sources

| Host | Where `Config` comes from |
| --- | --- |
| the installed CLI and TUI | home directory, project directory, environment, flags |
| a library import (Node, Next.js) | **nothing from disk** — the host parses its own object with the schema |
| this repository | only the development fixture, `examples/config.json` |

For the CLI and TUI, from weakest to strongest:

```
built-in defaults
  → ~/.wraith/config.json          (WRAITH_HOME moves the root)
  → .wraith/config.json            shared with the team, committed
  → .wraith/config.local.json      personal, gitignored
  → ~/.wraith/credentials.json     API keys only
  → WRAITH_* and provider key variables
  → command-line flags
```

Everything of the user's lives in one directory, `~/.wraith/` (config, credentials, prompt
override, sessions, caches), not split across platform conventions. Someone reading a
session journal by hand after something went wrong has to be able to find it. Claude Code and
Codex settled the same way, with a relocation variable; ours is `WRAITH_HOME`.

`loadConfig` and `setConfigValue` are the only readers and writers of these files. A library
never touches the disk: system prompts and default tools are compiled in, and `prompt.md` only
overrides.

**Edge runtimes are not a target, by decision.** A run takes minutes, `node:fs` does not exist
there so the file tools are useless, and the platforms themselves moved AI workloads to Node.
The claim is "any Node host". The layer rules keep a portable split possible later.

## Which project am I in

`config/paths.ts` answers three questions with three anchors in `AppPaths`:

| Question | Anchor |
| --- | --- |
| whose team config and prompt | nearest `.wraith/` going up from `cwd`, **not past the checkout root** (`projectRoot`) |
| which branch, which `--continue` | the checkout: nearest directory with `.git` (`checkoutRoot`, `gitDir`) |
| whose sessions, trust and `config.local.json` | the repository: the main checkout, also from a worktree (`repoRoot`) |

Tools always run in `cwd`. Outside git all three fall back to the nearest `.wraith/` going up,
or `cwd`.

- **Git is read from files, not by spawning `git`.** The probes are ports (`hasProjectDir`,
  `entryKind`, `readFile`), so `paths.ts` resolves Windows paths on Linux in tests, and a
  host without a disk passes none of them.
- **A worktree inherits the repository's identity only on proof.** Its admin directory must
  sit in the common `.git/worktrees/`, its `commondir` must lead there, its back-pointer must
  name this checkout, and the main checkout must really own that `.git`. Without the proof an
  unpacked archive with a planted `.git` file would borrow another repository's trust. Any
  mismatch (submodule, bare repository, `--separate-git-dir`, a symlinked path) makes the
  worktree its own repository: failing safe.
- **The home directory is never a project**, neither while searching nor as the fallback.
  `~` holds `~/.wraith`, and most repositories on Windows live under the home directory, so
  without this guard every one of them silently became the same project. A repository in the
  home directory (dotfiles) does not count either. With no project, the project fields of
  `AppPaths` are `undefined`, so the compiler points at every place that must handle it.
- **`config.local.json` in a worktree is the main checkout's file**, read and written; a copy
  per worktree would drift at the first `config set`. `config.json` and `prompt.md` belong to
  the branch and come from the checkout you stand in.
- A directory without its own git inside a repository belongs to that repository.

## Settings you can see

**A key no schema declares is reported, not refused.** It lands in `ignored` with its file,
and the CLI says it on every run: stripped silently, a misspelled key was a setting that did
nothing while the file looked right. Not an error, because one file serves several hosts and
each knows only its own `extend`. Permission rules are the exception and are strict
([approvals](./approvals.md)): there a dropped key widens what is allowed.

`wraith config show` prints the merged config, so every `.default()` in the schema is
visible and every `.optional()` disappears. **If a field's default has a name, the field is
not optional**: it gets that name as its default (`INHERIT_MODEL`, `"inherit"`, for model
references). A setting you must know about in advance to see is a setting for its author.
`optional()` stays where absence has no name (`session.dir`, a provider's `baseURL`).

`setConfigValue` writes one key. Its rules, each from a bug it once was:

1. It writes what the user wrote, never the merged config, or every default freezes into the
   file and later default changes never reach that user.
2. The team layer is not the default: it writes `.wraith/config.local.json`, or
   `~/.wraith/config.json` without a project. The team file only when asked.
3. It returns the file it changed, and the UI says so.
4. It validates before writing; a file that fails the schema breaks the next start.
5. Secrets never go this way: it refuses `providers.<name>.apiKey`.
6. Adding to a list reads the layer (`readConfigLayer`), not the merged config, or team rules
   get copied into a personal file.
7. Writing the first provider entry writes the schema's default providers with it, or the
   user who adds one provider loses the built-in one.
8. A key the schema does not know is rejected (`z.object()` strips it and reports success).
   Removing a key skips the check so an old typo can be cleaned; reading stays lenient.

A host may add its own settings by passing a zod schema as `extend` to both `loadConfig` and
`setConfigValue`; a key that collides with core is an error at start. The CLI keeps its
extension in `apps/cli/src/host-config.ts`, and a test fails if anything else in `apps/cli`
calls those two functions directly — a setting read and written with different schemas
disappears silently.

## Trusting a project

A cloned repository's `.wraith/config.json`, or only a `.env`, could switch on `yolo`, add
`allow` rules, point `tools.ripgrepPath` at a file in the repository (which `doctor` then ran)
or point a provider's `baseURL` elsewhere so the user's key and code go there.

**The question belongs to the host; the mechanism is in core**, like approvals:

- `loadConfig({ project: "trusted" | "untrusted" })` — **required, no default**. A host that
  forgets cannot get trust by accident; a default of `"trusted"` would make every bot running
  on other people's pull requests unsafe by construction.
- `inspectProject()` says whether there is anything to ask about: project config files, its
  prompt, kinds of agent and AGENTS.md files, and the **names** of `WRAITH_*` variables
  declared in the workspace's `.env*` files, never their values.
- `"untrusted"` skips both project files and the workspace's `WRAITH_*` variables.
- **A hard floor regardless of trust:** project files never set `permissions.mode: "yolo"` or
  enable the classifier; a workspace `.env` never sets `WRAITH_PERMISSIONS_MODE=yolo` or
  `WRAITH_HOME`. People click "yes" by reflex; the floor needs no click. `WRAITH_HOME` from a
  workspace is the worst case — it moves the user's directory and its trust file with it.
- Nothing is skipped silently: `LoadedConfig.ignored` lists each skipped setting with its
  file and reason, and `doctor` and `config show` print it.

The CLI host (`apps/cli/src/trust.ts`) asks only when `inspectProject` found something, on
stderr, before anything from the project is loaded. The answer, "no" included, is stored in
`~/.wraith/trusted.json`, keyed by the exact repository path with no inheritance from parent
directories. Reading and writing that file is core's (`config/trust.ts`, `readTrust` and
`writeTrust`), so `createCodingAgent({ config: "remembered" })` sees what `wraith trust`
stored; asking stays the host's. `--trust` is for one run, `wraith trust [--revoke]` for good; without a terminal
and without a stored answer the project is untrusted. A server asks nobody: it passes the
decision from its own logic. Not done on purpose: asking again when a trusted project's config
changes.

### Kinds of agent written as files

`loadSubagents(dirs)` reads one `<name>.md` per kind of agent: a few `key: value` lines between
two `---`, then the role. It is a function the host calls with the directories it chose; nothing
in core reads them on its own, and `createSubagents` takes the result as data.

- **A project's file is a role its author gives an agent that runs with the user's tools**, so
  it is settings like the project's prompt. `inspectProject()` lists these files among what
  there is to ask about: a host that finds nothing to ask trusts, and a repository holding
  nothing but an `agents` directory would otherwise have handed over a role by being opened.
- **An untrusted project's directory is withheld, not only reported.** `loadConfig` returns
  `paths.projectAgentsDir` as `undefined` for it and names it in `ignored`. The CLI reads
  whatever the loaded paths carry (`apps/cli/src/agents.ts`) and decides nothing itself, so
  the rule has one owner. It must use the paths a config was loaded with, never
  `resolveAppPaths` afresh.
- `~/.wraith/agents` is read first and the project's after it, so a trusted project's kind
  stands in for the user's of that name, and either may replace a built-in one.
- **The header is not YAML, and there is no YAML parser.** Each line is `key: value`; a list
  or a value over several lines is refused with its line number. Read loosely, a mistyped
  `tool:` would be nothing, and the agent would have every tool. An unknown key is refused for
  the same reason.
- Files are not portable from other agents anyway: their tools have other names.
- A file that gives no agent is said at the start of a run and in `doctor`, with the reason.
- Read once per process: the kinds are listed in the `subagent` tool's description, which
  opens every request.

### AGENTS.md

`loadInstructions({ config, paths, project }, { cwd })` reads the instruction files: the
user's own (`~/.wraith/AGENTS.md`), then, for a trusted project, one per directory from the
checkout's root down to `cwd`. `instructions.files` names what is looked for in each
directory, first found wins; `instructions.maxBytes` caps them all together, and a file cut
there says so to the model and to the user. The host calls it and hands the text to
`createAgent({ instructions })`; the loop sends it (see `agent/instructions.ts`).

- **They are settings like the project's prompt**, so `inspectProject()` lists them and an
  untrusted project's are reported in `ignored` and not read. A repository with nothing but an
  AGENTS.md is asked about. Codex skips them for an untrusted project too.
- **A message, not the system prompt.** The project's words would otherwise speak with the
  application's authority, and a file edited mid-session would cost the prompt cache. Codex
  and Claude Code send them as a user-role message; we send a host message, so the classifier
  and the transcript never take them for the user's words.
- **The trust question has to know the names before any config is loaded.** `inspectProject`
  takes them from `overrides`, else the user's config, else the default; a project's own
  choice needs no guess, because its config file is asked about already.
- **A worktree reads its own files.** The walk starts at `checkoutRoot`, not `repoRoot`, as
  `prompt.md` comes from the checkout you stand in.
- Read for every build: an edit reaches the next session or model change, not a running turn.
  A resumed session whose history holds the same text is not sent it again.

## API keys

**Core does not discover secrets; the host passes them resolved.** `registryFromConfig`
takes the environment as an `env` option, and a host that passes none reads no environment.
A library builds `Config` itself and passes `apiKey` directly.

The order is environment first, then `credentials.json`, then a key written in a config file.
That is deliberate: Claude Code does the same, Codex the opposite. Its one weakness is an old
`export` in a shell profile beating a key saved a minute ago, so the source of every key is
reported by name (`keyOrigin`, shown by `wraith key list` and `doctor`), never its value. We
inform rather than ask: every source is the same kind of key for the same provider, so nothing
about the account or billing changes between them.

- `credentials.json` is a separate file because `config.json` is committed and printed.
  `0600` on POSIX; Windows relies on the profile directory's ACL.
- **The compiled binary reads neither `.env` nor `bunfig.toml` from the working directory**
  (`--no-compile-autoload-dotenv`, `--no-compile-autoload-bunfig`): a repository's
  `bunfig.toml` ran its `preload` inside the binary, and a `.env` with `HTTPS_PROXY` routed
  traffic through a proxy, both before the trust question. Running from source still loads
  `.env`.
- `workspaceEnvKeys` checks the names of provider variables in the workspace's `.env`, because
  a variable from the shell and one from a file in the workspace look identical in
  `process.env`, and a key in the workspace is one `read_file` away from the transcript.
- A service key that is not a provider's (Exa, for search) lives in
  `LoadedConfig.serviceKeys`, not in `Config`, because `Config` is what `config show` prints.
- `redactConfig` is a mechanism, not decoration: anything new that prints configuration goes
  through it.
- Not done: our own `.env` parser, an `apiKeyHelper` command (cheap to add when asked, since
  all environment reading sits in one place).

## Application identity

A product built on core calls `defineApp({ name })`, and `.<name>/`, `~/.<name>/` and
`<NAME>_*` follow; file names inside the directory stay fixed. Core says what is wrong in an
error; the host says what command fixes it. One trap: the "home directory is never a project"
guard compares against the app's own directory name. A product named `.forge` that still
guarded against `.wraith` would pass every other test and break exactly like the bug the
guard exists for. The regression with a custom name in `core/test/config/paths.test.ts` is not
a duplicate.
