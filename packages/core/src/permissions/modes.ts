import type { Config } from "../config/schema";

/**
 * Who answers a permission question: a person, the classifier first, or nobody
 * because everything is approved. Not the policy's `PermissionMode`, which has
 * a `deny` value: this is which handler sits in the chain, a host's choice.
 */
export type ApprovalMode = "ask" | "auto" | "yolo";

export interface ApprovalModes {
  /** Where this process starts. */
  initial: ApprovalMode;
  /**
   * Every mode this process can reach. Decided at launch and never widened:
   * `yolo` is in the set only when a flag or the config file put it there, so
   * no keystroke can reach it.
   */
  reachable: readonly ApprovalMode[];
}

export interface ApprovalModeOptions {
  yolo: boolean;
  auto: boolean;
  /** Whether the host can switch at all. A one-shot run cannot; a chat can. */
  switchable: boolean;
}

/**
 * The launch-time half of the permission mode: where a host starts, and what
 * it may switch to. `classifier.enabled` folds into the mode and is not read
 * again, so the mode is the single truth about who answers. Otherwise a status
 * bar could say `ask` while a model decides, and switching to `ask` would turn
 * nothing off.
 */
export function approvalModes(config: Config, options: ApprovalModeOptions): ApprovalModes {
  // A config file that already says yolo leaves nothing to switch to: `ask` and
  // `auto` would both run the configured policy, which passes everything.
  if (config.permissions.mode === "yolo") return { initial: "yolo", reachable: ["yolo"] };

  const initial: ApprovalMode = options.yolo
    ? "yolo"
    : options.auto || config.permissions.classifier.enabled
      ? "auto"
      : "ask";

  if (!options.switchable) return { initial, reachable: [initial] };
  return { initial, reachable: options.yolo ? ["ask", "auto", "yolo"] : ["ask", "auto"] };
}
