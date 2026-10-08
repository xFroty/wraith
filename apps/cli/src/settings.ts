import {
  readConfigLayer,
  targetFor,
  type AppPaths,
  type Config,
  type ConfigLayer,
  type PermissionRule,
} from "@wraith-ai/core";
import { storeKey } from "./credentials";
import { setHostConfigValue } from "./host-config";

/**
 * Writing settings on behalf of a front end (§8.2.3).
 *
 * The front end names a setting and a layer; the disk, the validation and the
 * atomic replace stay here, where they already were. Nothing in this file
 * decides *which* layer — that is a property of the setting, and the screen
 * that offers it is the side that knows.
 */

export type SettingLayer = "user" | "project";

export interface SettingsWriter {
  values(paths: readonly string[]): Promise<Record<string, unknown>>;
  save(change: { path: string; value: unknown; layer: SettingLayer }): Promise<string>;
  addRule(rule: PermissionRule, layer: SettingLayer): Promise<string>;
  saveKey(provider: string, key: string): Promise<string>;
}

/** Walks a dotted path into a loaded config. Missing reads as `undefined`. */
function valueAt(source: unknown, path: string): unknown {
  let cursor = source;
  for (const segment of path.split(".")) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

/**
 * `project` means the personal file beside the team's, and the user's own file
 * when this is not a project at all — which is what `targetFor` does with no
 * layer named. Resolved here because whether there is a project is a fact about
 * the disk, and the caller gets the path back rather than having to guess.
 */
function resolve(layer: SettingLayer): ConfigLayer | undefined {
  return layer === "user" ? "user" : undefined;
}

/**
 * `reload` is what makes "applies after a rebuild" true rather than hopeful.
 *
 * The workspace read the config files once, at startup, and `buildAgent` reads
 * its settings out of that copy — so without this a setting written from the
 * screen would still be the old one at the next `/model`, and the row promising
 * otherwise would be lying. The same goes for a key and a provider entry: the
 * host's `reload` makes the registry again, and `reloadCatalog` the catalog,
 * so what `/provider` writes works without a restart (§5.9.1).
 */
export function settingsWriter(
  paths: AppPaths,
  reload: () => Config,
  reloadCatalog: () => Promise<void> = async () => undefined,
): SettingsWriter {
  return {
    values: async (wanted) => {
      const config = reload();
      return Object.fromEntries(wanted.map((path) => [path, valueAt(config, path)]));
    },

    save: async (change) => {
      const target = resolve(change.layer);
      const file = await setHostConfigValue(paths, {
        path: change.path,
        value: change.value,
        ...(target === undefined ? {} : { layer: target }),
      });
      // A provider that was not there before has no table in the catalog yet.
      if (change.path.startsWith("providers.")) await reloadCatalog();
      else reload();
      return file;
    },

    async saveKey(provider, key) {
      await storeKey(paths.userCredentials, provider, key);
      // The registry read its keys when it was made, so it is made again.
      reload();
      // Always the user's own file, never the project's: a key inside the
      // workspace is a key one `read_file` from the transcript (§5.14).
      return paths.userCredentials;
    },

    async addRule(rule, layer) {
      // Read from the layer, never from the merged config: the merge carries
      // the team's rules, and writing them back would copy every one of them
      // into this person's file, where nobody would ever look for them again
      // (§5.10.2, rule 1).
      const target = resolve(layer);
      const file = await readConfigLayer(targetFor(paths, target));
      const permissions = file["permissions"];
      const existing =
        typeof permissions === "object" && permissions !== null && !Array.isArray(permissions)
          ? (permissions as Record<string, unknown>)["rules"]
          : undefined;
      const rules = Array.isArray(existing) ? existing : [];

      // A rule already written down is not written twice. The card can offer
      // the same grant again — a second call matching the same pattern still
      // asks while the first grant is only in this session's overrides — and a
      // file that grows a duplicate on every press is one nobody can read.
      const encoded = JSON.stringify(rule);
      const next = rules.some((entry) => JSON.stringify(entry) === encoded)
        ? rules
        : [...rules, rule];

      const written = await setHostConfigValue(paths, {
        path: "permissions.rules",
        value: next,
        ...(target === undefined ? {} : { layer: target }),
      });
      reload();
      return written;
    },
  };
}
