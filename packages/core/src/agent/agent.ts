import { type Model, toModel } from "../providers/model";
import type { AgentLanguageModel } from "../providers/types";
import type { Compactor } from "./compact";
import type { ModelPrices } from "./cost";
import { type Logger, noopLogger } from "../logger";
import { type StopCondition, isStepCount } from "./stop";
import { type ToolRunner, emptyToolRunner } from "./tools";

/**
 * Everything the loop needs, assembled once and reused.
 *
 * Clock and id generator are injected rather than reached for, because events
 * carry both — a test that cannot pin them cannot assert on an event stream.
 */

export interface AgentOptions {
  /**
   * A `Model` from a provider or a registry, or a bare AI SDK model. A bare one
   * brings its own ids and nothing else: no prices, no window, no cache fields.
   */
  model: Model | AgentLanguageModel;
  system?: string;
  /**
   * The user's and the project's instruction files (`loadInstructions`), sent
   * as a message in the conversation, not in `system`: a run sends them when
   * the history does not hold this text, and again after a compaction.
   */
  instructions?: string | undefined;
  tools?: ToolRunner;
  /**
   * What this model costs, over what the model says. The core owns no catalog,
   * and a host with no prices gets no cost figure rather than an invented one.
   */
  pricing?: ModelPrices;
  /**
   * Window size, over what the model says, for `run-start`. A remote front end
   * cannot reach the capability catalog, so it draws its meter from this.
   */
  contextLimit?: number;
  /** Absent means no compaction. */
  compactor?: Compactor;
  /** Absent or undefined: 100. Undefined too, so an unset config limit passes straight in. */
  maxSteps?: number | undefined;
  stopWhen?: StopCondition;
  logger?: Logger;
  now?: () => number;
  newId?: (prefix: string) => string;
}

export interface Agent {
  readonly model: Model;
  readonly system: string | undefined;
  readonly instructions: string | undefined;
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

export const DEFAULT_MAX_STEPS = 100;

function defaultIdGenerator(): (prefix: string) => string {
  let counter = 0;
  return (prefix) => `${prefix}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createAgent(options: AgentOptions): Agent {
  const model = toModel(options.model);
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;

  return {
    model,
    system: options.system,
    instructions: options.instructions,
    tools: options.tools ?? emptyToolRunner,
    pricing: options.pricing ?? model.pricing,
    contextLimit: options.contextLimit ?? model.contextLimit,
    compactor: options.compactor,
    maxSteps,
    stopWhen: options.stopWhen ?? isStepCount(maxSteps),
    logger: options.logger ?? noopLogger,
    now: options.now ?? Date.now,
    newId: options.newId ?? defaultIdGenerator(),
  };
}
