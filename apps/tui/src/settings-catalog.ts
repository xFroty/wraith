import type { SettingLayer } from "./deps";

/**
 * The settings `/config` offers, and nothing else.
 *
 * Curated on purpose. The schema has dozens of knobs and gemini-cli, which has
 * hundreds, still shows only about four in ten of them in its own dialog — a
 * screen listing everything is a screen nobody reads, and the ones left out are
 * still reachable through `wraith config set`. What earns a row here is a
 * setting somebody changes while using the application, whose values can be
 * chosen from a list rather than typed.
 *
 * Two fields carry the decisions from §8.2.3:
 *
 *   - **`layer`** is per setting, not per screen. A permission is a fact about
 *     this repository and belongs beside the team's file; a preference is a fact
 *     about this person and belongs in their own. One default for the whole
 *     screen would be wrong for half of it.
 *   - **`applies`** is what the row promises. `now` reaches the running turn,
 *     `rebuild` waits for the next agent, `restart` for the next launch — and
 *     saying which is the difference between a setting and a setting that looks
 *     like it did nothing.
 */

export interface SettingChoice {
  value: unknown;
  label: string;
}

export type SettingSection = "permissions" | "classifier" | "interface" | "session";

export interface SettingDef {
  /** Dotted path into the config schema, exactly as `config set` takes it. */
  path: string;
  label: string;
  section: SettingSection;
  layer: SettingLayer;
  /**
   * Values to choose between. Anything not expressible this way is not here —
   * except `defaultModel`, whose empty list the controller answers with the
   * `/model` search.
   */
  choices: readonly SettingChoice[];
  applies: "now" | "rebuild" | "restart";
  /** One line under the row. */
  help: string;
}

const ON_OFF = (on: string, off: string): readonly SettingChoice[] => [
  { value: true, label: on },
  { value: false, label: off },
];

export const SETTINGS: readonly SettingDef[] = [
  {
    path: "permissions.workspaceWrites",
    label: "writes inside the workspace",
    section: "permissions",
    layer: "project",
    choices: [
      { value: "ask", label: "ask" },
      { value: "allow", label: "allow" },
    ],
    // The one setting the policy reads late, so the one that can say `now`.
    applies: "now",
    help: "whether editing files in this project needs approval",
  },
  {
    path: "permissions.classifier.enabled",
    label: "classifier on by default",
    section: "classifier",
    layer: "user",
    choices: ON_OFF("on", "off"),
    // It folds into the *starting* mode, and the mode of a session already
    // under way belongs to Shift+Tab (§M7, session 2, step 4).
    applies: "restart",
    help: "whether sessions start in auto, with a model answering",
  },
  {
    path: "permissions.classifier.onUnsure",
    label: "when the classifier cannot answer",
    section: "classifier",
    layer: "user",
    choices: [
      { value: "ask", label: "ask a human" },
      { value: "deny", label: "refuse" },
    ],
    applies: "rebuild",
    help: "a timeout, a provider error, or an answer nobody can parse",
  },
  {
    path: "defaultModel",
    label: "default model",
    section: "session",
    // `layer` and `applies` are never read for this row: it opens the `/model`
    // search, where Ctrl+S and Ctrl+G choose the layer (§5.9.1).
    layer: "user",
    choices: [],
    applies: "now",
    help: "what new sessions start on — opens the model search",
  },
  {
    path: "compaction.enabled",
    label: "compact history when it fills",
    section: "session",
    layer: "user",
    choices: ON_OFF("on", "off"),
    applies: "rebuild",
    help: "summarise older turns instead of failing at the window",
  },
  {
    path: "session.autoTitle",
    label: "name sessions with a model",
    section: "session",
    layer: "user",
    choices: ON_OFF("on", "off"),
    applies: "now",
    help: "one short call after the first turn, so /resume is readable",
  },
  {
    path: "tui.mode",
    label: "frame at startup",
    section: "interface",
    layer: "user",
    choices: [
      { value: "fullscreen", label: "fullscreen" },
      { value: "classic", label: "classic" },
    ],
    // `/tui` switches the live one; this is only what the next launch does.
    applies: "restart",
    help: "which frame new sessions open in — /tui switches this one",
  },
  {
    path: "tui.mouse",
    label: "mouse",
    section: "interface",
    layer: "user",
    choices: ON_OFF("on", "off"),
    applies: "restart",
    help: "the wheel scrolls the transcript; off gives it back to the terminal",
  },
  {
    path: "tui.copyOnSelect",
    label: "copy when a drag ends",
    section: "interface",
    layer: "user",
    choices: ON_OFF("on", "off"),
    applies: "restart",
    help: "off leaves the selection for Ctrl+C — useful inside tmux or Zellij",
  },
  {
    path: "tui.suspendOnEdit",
    label: "stand aside for $EDITOR",
    section: "interface",
    layer: "user",
    choices: [
      { value: "auto", label: "when it needs the terminal" },
      { value: "always", label: "always" },
      { value: "never", label: "never" },
    ],
    applies: "restart",
    help: "whether the frame comes down while the editor is open",
  },
];

export function settingsIn(section?: SettingSection): readonly SettingDef[] {
  return section === undefined
    ? SETTINGS
    : SETTINGS.filter((setting) => setting.section === section);
}

export function settingAt(path: string): SettingDef | undefined {
  return SETTINGS.find((setting) => setting.path === path);
}

/** How a stored value reads on the row. Unset shows as the schema's own word. */
export function labelFor(setting: SettingDef, value: unknown): string {
  const choice = setting.choices.find((option) => option.value === value);
  return choice?.label ?? (value === undefined ? "—" : String(value));
}
