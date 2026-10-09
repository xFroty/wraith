import {
  APP_NAME,
  CORE_VERSION,
  checkBash,
  checkRipgrep,
  createProviderRegistry,
  describeBash,
  describeRipgrep,
  isDevBuild,
} from "@wraith-ai/core";
import { catalogStatus } from "../capabilities";
import { readFailures } from "../frame";
import { loadHostConfig } from "../host-config";
import { fileCredentialStore } from "../oauth-store";
import { bundledRipgrep } from "../ripgrep";
import { describeSearch } from "../tool-options";
import { providerEnv, type Scope, trustReport } from "../trust";

/**
 * `wraith doctor` — what works here, before the model finds out (§8.2.5).
 *
 * M6's criterion is "starts on a clean machine without Bun", and that is true
 * and incomplete. The binary carries its own runtime, its prompt and a copy of
 * ripgrep; it does not carry git, and it cannot carry an API key. On a machine
 * missing those, it starts **without a single message** and the first sign of
 * trouble is two of seven tools silently doing nothing.
 *
 * So this command differs from `config show` in three ways. It reports state
 * rather than settings — `config show` says what was written in
 * `tools.bashPath`, this says what was actually found. It never prints a key,
 * only where it came from, using the same code as `key list`. And it exits 2
 * when something is missing, so an install script can ask rather than a person
 * having to read.
 */

const LABEL_WIDTH = 16;

interface Row {
  label: string;
  value: string;
  /** Missing things set the exit code; warnings are said, not counted. */
  ok: boolean;
}

function render(row: Row): string {
  return `  ${row.ok ? "✓" : "✗"} ${row.label.padEnd(LABEL_WIDTH)} ${row.value}`;
}

/**
 * Whether this process is a compiled binary.
 *
 * The obvious test — does `import.meta.dir` sit in the virtual filesystem —
 * looks right and is wrong: the bundler rewrites it per module, so the entry
 * point sees `B:\~BUN\root` while every module it imported still reports its
 * original source directory. Measured, after `doctor` cheerfully told a real
 * binary it was running from source. `Bun.embeddedFiles` is a runtime value
 * rather than a rewritten literal, and it answers the question this row is
 * actually about: is this thing carrying its own assets.
 */
function runningFrom(): string {
  return Bun.embeddedFiles.length > 0 ? "binary" : "from source";
}

function age(fetchedAt: number | undefined): string {
  if (fetchedAt === undefined) return "never fetched";
  const days = Math.floor((Date.now() - fetchedAt) / (24 * 60 * 60 * 1_000));
  const on = new Date(fetchedAt).toISOString().slice(0, 10);
  return days <= 0 ? `fetched today (${on})` : `fetched ${on}, ${String(days)}d ago`;
}

export async function doctor(scope: Scope): Promise<{ output: string; ok: boolean }> {
  const loaded = loadHostConfig(scope);
  const { config, paths, configFiles, workspaceEnvKeys } = loaded;

  const registry = createProviderRegistry(config, { env: providerEnv(loaded) });

  const frameFailures = await readFailures(paths, CORE_VERSION);

  const bundled = await bundledRipgrep();
  const [bash, ripgrep, catalog] = await Promise.all([
    checkBash(config.tools.bashPath),
    checkRipgrep({
      ...(config.tools.ripgrepPath === undefined ? {} : { configured: config.tools.ripgrepPath }),
      ...(bundled === undefined ? {} : { bundled }),
      cacheDir: paths.cacheDir,
    }),
    catalogStatus(paths.cacheDir),
  ]);

  const rows: Row[] = [
    {
      label: "version",
      value: `${CORE_VERSION} · ${process.platform}-${process.arch} · ${runningFrom()}`,
      // A binary still reporting the dev version means `--define` did nothing,
      // which is the one way this knob breaks and it breaks silently (§11).
      ok: isDevBuild() === (runningFrom() === "from source"),
    },
    { label: "bash", value: describeBash(bash), ok: bash.mode !== "missing" },
    { label: "ripgrep", value: describeRipgrep(ripgrep), ok: ripgrep.mode !== "missing" },
  ];

  const providers = registry.providerNames();
  if (providers.length === 0) {
    rows.push({ label: "provider keys", value: "(no providers configured)", ok: false });
  }
  const signIns = fileCredentialStore(paths.userOAuthDir);
  for (const name of providers) {
    const origin = registry.keyOrigin(name);
    if (origin.source === "sign-in") {
      // Only whether a sign-in is on file: its token refreshes on use, so an
      // expired one here is not a fault.
      const signedIn = (await signIns.read(name)) !== undefined;
      rows.push({
        label: `sign-in ${name}`,
        value: signedIn ? `signed in (${paths.userOAuthDir})` : `not signed in — run "${APP_NAME} login ${name}"`,
        ok: signedIn,
      });
      continue;
    }
    rows.push({
      label: `key ${name}`,
      value:
        origin.source === "env"
          ? origin.variable
          : origin.source === "config"
            ? "stored (credentials.json or config)"
            : `not set — set ${origin.variable} or run "${APP_NAME} key set ${name}"`,
      ok: origin.source !== "none",
    });
  }

  rows.push(
    {
      label: "web search",
      value: describeSearch(loaded),
      // Never a failure: it runs without a key, and being off is a choice.
      ok: true,
    },
    {
      label: "model catalog",
      value:
        config.capabilities.source === "off"
          ? "off (capabilities.source)"
          : [
              `${age(catalog.fetchedAt)} · ${String(catalog.models)} models`,
              // A floor whose age nobody knows is a floor nobody refreshes.
              catalog.snapshot === ""
                ? "no snapshot"
                : `snapshot ${catalog.snapshot} (${String(catalog.snapshotModels)})`,
            ].join(" · "),
      // Never a failure: the catalog is a convenience and its absence costs one
      // early compaction, not a run (§5.11).
      ok: true,
    },
    {
      label: "project",
      value:
        loaded.project === "untrusted"
          ? `${paths.projectRoot} (untrusted — its own settings are not loaded)`
          : `${paths.projectRoot} (${configFiles.length === 0 ? "no config file" : `${String(configFiles.length)} config file(s)`})`,
      ok: true,
    },
    {
      label: "chat frame",
      value:
        frameFailures === 0
          ? `${config.tui.mode} (tui.mode)`
          : `${config.tui.mode} (tui.mode) · ${String(frameFailures)} failed fullscreen start(s) on ${CORE_VERSION}`,
      // Never a failure. A terminal that cannot take the screen still runs the
      // classic frame, and calling that broken would put a red line in front of
      // somebody whose setup works (§8.3.2).
      ok: true,
    },
  );

  const lines = [`${APP_NAME} doctor`, "", ...rows.map(render)];

  // Said, not counted: an ignored project setting is the protection working (§5.10.3).
  const ignored = trustReport(loaded).slice(1);
  if (ignored.length > 0) lines.push("", "project settings not applied:", ...ignored);

  if (workspaceEnvKeys.length > 0) {
    // A warning rather than a failure: it works, which is the problem. The
    // compiled binary loads this file automatically (§11) and it sits inside
    // the workspace the agent reads without asking — so the key is one
    // read_file from the model's transcript.
    lines.push(
      "",
      `warning: a .env file in ${paths.projectRoot} declares ${workspaceEnvKeys.join(", ")}.`,
      "  That file is inside the workspace, where the agent reads without asking.",
      `  Run "${APP_NAME} key set <provider>" to store the key outside it instead.`,
    );
  }

  const missing = rows.filter((row) => !row.ok);
  if (missing.length > 0) {
    lines.push("", `missing: ${missing.map((row) => row.label).join(", ")}`);
  }

  return { output: lines.join("\n"), ok: missing.length === 0 };
}
