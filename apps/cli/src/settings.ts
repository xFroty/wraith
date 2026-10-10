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
 * Writing settings on behalf of a front end.
 *
 * The front end names a setting and a layer. The disk, the validation and the
 * atomic replace stay here. Nothing in this file decides which layer a setting
 * goes to: the front end that offers the setting knows that.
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
 * `project` resolves to `undefined`, so `targetFor` picks the personal file
 * beside the team's, or the user's own file when there is no project.
 */
function resolve(layer: SettingLayer): ConfigLayer | undefined {
  return layer === "user" ? "user" : undefined;
}

/**
 * `reload` runs after each write: `buildAgent` reads settings from the copy
 * the workspace took at startup, so without it the next `/model` sees the old
 * value. A key or provider entry also needs the registry remade (`reload`) and
 * the catalog remade (`reloadCatalog`), so `/provider` works without a restart.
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
      // workspace is a key one `read_file` from the transcript.
      return paths.userCredentials;
    },

    async addRule(rule, layer) {
      // Read from the layer, never the merged config: writing the merge back
      // would copy the team's rules into this person's file.
      const target = resolve(layer);
      const file = await readConfigLayer(targetFor(paths, target));
      const permissions = file["permissions"];
      const existing =
        typeof permissions === "object" && permissions !== null && !Array.isArray(permissions)
          ? (permissions as Record<string, unknown>)["rules"]
          : undefined;
      const rules = Array.isArray(existing) ? existing : [];

      // A rule already in the file is not written again. The card can offer
      // the same grant again, and each duplicate would grow the file.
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
