import {
  loadConfig,
  reasoningEffortSchema,
  setConfigValue,
  type AppPaths,
  type Config,
  type ConfigInput,
  type LoadConfigOptions,
  type LoadedConfig,
  type SetConfigValue,
} from "@wraith-ai/core";
import { z } from "zod";

/**
 * The settings only this application reads (§5.10.4).
 *
 * They live in the same files as the core's and are validated with them, but
 * the core declares none of them: another host has no mouse to switch off.
 */
export const hostSettings = z.object({
  /** The effort for a model whose profile names none. Absent leaves it to the provider. */
  defaultEffort: reasoningEffortSchema.optional(),
  tui: z
    .object({
      /**
       * Fullscreen by default. The classic frame is not a lesser mode — it is
       * the fallback for terminals where the alternate screen fails, and it has
       * to keep working on its own (§8.3.2).
       */
      mode: z.enum(["fullscreen", "classic"]).default("fullscreen"),
      /**
       * Mouse reporting takes the terminal's own selection away, and no
       * protocol offers the wheel without it — so the switch exists from the
       * first day rather than after the first person over ssh cannot copy
       * anything (§8.3.3).
       */
      mouse: z.boolean().default(true),
      /** Lines per wheel notch. No terminal says, and it cannot be detected. */
      scrollSpeed: z.number().int().positive().max(20).default(3),
      /**
       * Whether opening the transcript in `$EDITOR` takes the screen away.
       *
       * `auto` guesses from the editor's name, because nothing can be asked:
       * a terminal editor needs the screen and a window editor does not. The
       * guess is a list, so it is wrong for somebody — hence the override,
       * from the first day rather than after the first complaint (§8.3.2).
       */
      suspendOnEdit: z.enum(["auto", "always", "never"]).default("auto"),
      /**
       * Whether releasing a drag copies what it selected (§8.3.5). On, because
       * `Ctrl+Shift+C` never reaches us in Windows Terminal; switchable, because
       * inside tmux or Zellij two layers copying on select race each other.
       */
      copyOnSelect: z.boolean().default(true),
    })
    .prefault({}),
});

export type HostConfig = Config & z.infer<typeof hostSettings>;

export type LoadHostConfigOptions = Omit<LoadConfigOptions, "extend" | "overrides"> & {
  overrides?: ConfigInput & z.input<typeof hostSettings>;
};

/**
 * Every read and every write in this application goes through these two. A
 * write that skipped the extension would be refused as an unknown name, and a
 * read that did would strip what the write put there.
 */
export function loadHostConfig(options: LoadHostConfigOptions): LoadedConfig<HostConfig> {
  return loadConfig({ ...options, extend: hostSettings });
}

export function setHostConfigValue(paths: AppPaths, change: SetConfigValue): Promise<string> {
  return setConfigValue(paths, change, { extend: hostSettings });
}
