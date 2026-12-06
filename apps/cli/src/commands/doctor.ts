import {
  APP_NAME,
  CORE_VERSION,
  checkBash,
  checkMcpServer,
  checkRipgrep,
  registryFromConfig,
  describeBash,
  describeJobRunner,
  describeRipgrep,
  fileCredentialStore,
  isDevBuild,
  jobRunner,
} from "@wraith-ai/core";
import { loadAgents } from "../agents";
import { catalogStatus } from "../capabilities";
import { readFailures } from "../frame";
import { loadHostConfig } from "../host-config";
import { bundledRipgrep } from "../ripgrep";
import { describeSearch } from "../tool-options";
import { loadsDotEnv, mcpEnv, providerEnv, type Scope, trustReport } from "../trust";

/**
 * `wraith doctor` — what works here, before the model finds out.
 *
 * The binary carries neither git nor API keys. On a machine missing either, the
 * first sign is tools silently doing nothing. This reports what was found
 * rather than what is configured, never prints a key (only where it came
 * from, using the same code as `key list`), and exits 2 when something is
 * missing, so an install script can read the exit code.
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
 * Whether this process is a compiled binary, read from `Bun.embeddedFiles`.
 * `import.meta.dir` is rewritten per module by the bundler, so it cannot tell.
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

  const registry = registryFromConfig(config, { env: providerEnv(loaded) });

  const frameFailures = await readFailures(paths, CORE_VERSION);
  const kinds = await loadAgents(loaded);

  const bundled = await bundledRipgrep();
  const [bash, ripgrep, catalog, job] = await Promise.all([
    checkBash(config.tools.bashPath),
    checkRipgrep({
      ...(config.tools.ripgrepPath === undefined ? {} : { configured: config.tools.ripgrepPath }),
      ...(bundled === undefined ? {} : { bundled }),
      cacheDir: paths.cacheDir,
    }),
    catalogStatus(paths.cacheDir),
    jobRunner(paths.cacheDir),
  ]);

  const rows: Row[] = [
    {
      label: "version",
      value: `${CORE_VERSION} · ${process.platform}-${process.arch} · ${runningFrom()}`,
      // A binary still reporting the dev version means `--define` did nothing,
      // which is the one way this knob breaks and it breaks silently.
      ok: isDevBuild() === (runningFrom() === "from source"),
    },
    { label: "bash", value: describeBash(bash), ok: bash.mode !== "missing" },
    { label: "ripgrep", value: describeRipgrep(ripgrep), ok: ripgrep.mode !== "missing" },
  ];
  if (process.platform === "win32") {
    // Never a failure: without it commands still run, only a stop may leave a process behind.
    rows.push({ label: "process stop", value: describeJobRunner(job), ok: true });
  }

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

  // Checked, not connected: a server that downloads itself would make this slow.
  const servers = Object.entries(config.mcpServers).map(([name, entry]) => ({
    name,
    check: checkMcpServer(name, entry, mcpEnv(loaded)),
  }));
  if (servers.length > 0) {
    const broken = servers.filter((server) => server.check.kind === "invalid");
    const off = servers.filter((server) => server.check.kind === "disabled").length;
    rows.push({
      label: "mcp servers",
      value: [
        `${String(servers.length)} configured${off === 0 ? "" : `, ${String(off)} off`}`,
        ...broken.map((server) => `${server.name} will not start: ${server.check.kind === "invalid" ? server.check.reason : ""}`),
        `"${APP_NAME} mcp list" connects to them`,
      ].join(" · "),
      ok: broken.length === 0,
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
      // early compaction, not a run.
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
      label: "agents",
      value:
        kinds.skipped.length === 0
          ? Object.keys(kinds.agents).sort().join(", ")
          : `${Object.keys(kinds.agents).sort().join(", ")} · ${String(kinds.skipped.length)} file(s) not used`,
      // Never a failure: a bad file costs one kind of agent, and the two built in are always there.
      ok: true,
    },
    {
      label: "chat frame",
      value:
        frameFailures === 0
          ? `${config.tui.mode} (tui.mode)`
          : `${config.tui.mode} (tui.mode) · ${String(frameFailures)} failed fullscreen start(s) on ${CORE_VERSION}`,
      // Never a failure: a terminal that cannot take the screen still runs the
      // classic frame, and calling that broken would mark a working setup red.
      ok: true,
    },
  );

  const lines = [`${APP_NAME} doctor`, "", ...rows.map(render)];

  // Said, not counted: an ignored project setting is the protection working,
  // and a misspelled key has to be found to be fixed.
  const ignored = trustReport(loaded).slice(1);
  if (ignored.length > 0) lines.push("", "settings not applied:", ...ignored);

  // With the reason, so the file can be fixed without reading how they are parsed.
  if (kinds.skipped.length > 0) {
    lines.push("", "agent files not used:", ...kinds.skipped.map((file) => `  ${file.path} — ${file.reason}`));
  }

  if (workspaceEnvKeys.length > 0) {
    // A warning, not a failure: read or not, the file sits in the workspace
    // the agent reads without asking, so a key in it reaches the model.
    lines.push(
      "",
      `warning: a .env file in ${paths.projectRoot} declares ${workspaceEnvKeys.join(", ")}.`,
      loadsDotEnv()
        ? "  That file is inside the workspace, where the agent reads without asking."
        : "  This build does not read .env files, and the agent reads that one without asking.",
      `  Run "${APP_NAME} key set <provider>" to store the key outside it instead.`,
    );
  }

  const missing = rows.filter((row) => !row.ok);
  if (missing.length > 0) {
    lines.push("", `missing: ${missing.map((row) => row.label).join(", ")}`);
  }

  return { output: lines.join("\n"), ok: missing.length === 0 };
}
