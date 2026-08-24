import type { ModelCallSettings, ResolvedModel } from "../providers/types";
import type { Compactor } from "./compact";
import { type Logger, noopLogger } from "../logger";
import { type StopCondition, isStepCount } from "./stop";
import { type ToolRunner, emptyToolRunner } from "./tools";
import type { AgentLanguageModel } from "../providers/types";

/**
 * Everything the loop needs, assembled once and reused.
 *
 * Clock and id generator are injected rather than reached for, because events
 * carry both — a test that cannot pin them cannot assert on an event stream.
 */

export interface AgentOptions {
  model: AgentLanguageModel;
  modelId: string;
  providerName: string;
  /** Profile the model was named by, when one was used. Recorded in sessions. */
  modelRef?: string;
  system?: string;
  settings?: ModelCallSettings;
  tools?: ToolRunner;
  /** Absent means no compaction, which is what most tests and short runs want. */
  compactor?: Compactor;
  maxSteps?: number;
  stopWhen?: StopCondition;
  logger?: Logger;
  now?: () => number;
  newId?: (prefix: string) => string;
}

export interface Agent {
  readonly model: AgentLanguageModel;
  readonly modelId: string;
  readonly providerName: string;
  readonly modelRef: string | undefined;
  readonly system: string | undefined;
  readonly settings: ModelCallSettings;
  readonly tools: ToolRunner;
  readonly compactor: Compactor | undefined;
  readonly maxSteps: number;
  readonly stopWhen: StopCondition;
  readonly logger: Logger;
  readonly now: () => number;
  readonly newId: (prefix: string) => string;
}

const DEFAULT_MAX_STEPS = 20;

function defaultIdGenerator(): (prefix: string) => string {
  let counter = 0;
  return (prefix) => `${prefix}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createAgent(options: AgentOptions): Agent {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;

  return {
    model: options.model,
    modelId: options.modelId,
    providerName: options.providerName,
    modelRef: options.modelRef,
    system: options.system,
    settings: options.settings ?? {},
    tools: options.tools ?? emptyToolRunner,
    compactor: options.compactor,
    maxSteps,
    stopWhen: options.stopWhen ?? isStepCount(maxSteps),
    logger: options.logger ?? noopLogger,
    now: options.now ?? Date.now,
    newId: options.newId ?? defaultIdGenerator(),
  };
}

/** Builds an agent straight from a resolved model, carrying its call settings. */
export function agentForModel(
  resolved: ResolvedModel,
  options: Omit<
    AgentOptions,
    "model" | "modelId" | "providerName" | "modelRef" | "settings"
  > = {},
): Agent {
  return createAgent({
    ...options,
    model: resolved.model,
    modelId: resolved.modelId,
    providerName: resolved.providerName,
    modelRef: resolved.ref,
    settings: resolved.settings,
  });
}
