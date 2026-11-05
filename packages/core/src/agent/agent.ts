import type { RequestFields } from "../providers/cache";
import type { ModelCallSettings, ResolvedModel } from "../providers/types";
import type { Compactor } from "./compact";
import { type ModelPrices, resolvePrices } from "./cost";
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
  /** What a request keyed by the session sends to stay on its cache. Absent: nothing. */
  requestFields?: (key: string | undefined) => RequestFields;
  tools?: ToolRunner;
  /**
   * What this model costs. Injected, not looked up: the core owns no catalog,
   * and a host with no prices gets no cost figure rather than an invented one.
   */
  pricing?: ModelPrices;
  /**
   * Window size, for `run-start`. A remote front end cannot reach the
   * capability catalog, so without this only the CLI draws a context meter.
   */
  contextLimit?: number;
  /** Absent means no compaction. */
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
  readonly requestFields: (key: string | undefined) => RequestFields;
  readonly tools: ToolRunner;
  readonly pricing: ModelPrices | undefined;
  readonly contextLimit: number | undefined;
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
    requestFields: options.requestFields ?? (() => ({})),
    tools: options.tools ?? emptyToolRunner,
    pricing: options.pricing,
    contextLimit: options.contextLimit,
    compactor: options.compactor,
    maxSteps,
    stopWhen: options.stopWhen ?? isStepCount(maxSteps),
    logger: options.logger ?? noopLogger,
    now: options.now ?? Date.now,
    newId: options.newId ?? defaultIdGenerator(),
  };
}

/**
 * Builds an agent straight from a resolved model, carrying its call settings.
 *
 * `pricing` and `contextLimit` default to the resolved model's `info`; values
 * a host passes win. No lookup happens here: `info` comes in with the model.
 */
export function agentForModel(
  resolved: ResolvedModel,
  options: Omit<
    AgentOptions,
    "model" | "modelId" | "providerName" | "modelRef" | "settings" | "requestFields"
  > = {},
): Agent {
  const pricing = options.pricing ?? resolvePrices(resolved.info);
  const contextLimit = options.contextLimit ?? resolved.info?.contextLimit;

  return createAgent({
    ...options,
    model: resolved.model,
    modelId: resolved.modelId,
    providerName: resolved.providerName,
    modelRef: resolved.ref,
    settings: resolved.settings,
    requestFields: resolved.requestFields,
    ...(pricing === undefined ? {} : { pricing }),
    ...(contextLimit === undefined ? {} : { contextLimit }),
  });
}
