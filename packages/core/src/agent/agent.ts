import { type Model, toModel } from "../providers/model";
import type { AgentLanguageModel } from "../providers/types";
import type { Compactor } from "./compact";
import { type Logger, noopLogger } from "../logger";
import type { StopCondition } from "./stop";
import { type ToolRunner, emptyToolRunner } from "./tools";

/**
 * Everything the loop needs, assembled once and reused.
 *
 * Clock and id generator are injected rather than reached for, because events
 * carry both — a test that cannot pin them cannot assert on an event stream.
 */

export interface AgentOptions {
  /**
   * A `Model` from a provider or a registry, or a bare AI SDK model. Its window
   * and prices are the run's, so a new model brings its own. A bare one brings
   * its ids and nothing else; give it a window through `fromAiSdk(…).model(id, { contextLimit })`.
   */
  model: Model | AgentLanguageModel;
  /** Undefined too, here and in `compactor`, so `createAgent({ ...agent, model })` compiles. */
  system?: string | undefined;
  /**
   * The user's and the project's instruction files (`loadInstructions`), sent
   * as a message in the conversation, not in `system`: a run sends them when
   * the history does not hold this text, and again after a compaction.
   */
  instructions?: string | undefined;
  tools?: ToolRunner;
  /** Absent means no compaction. */
  compactor?: Compactor | undefined;
  /** Absent or undefined: 100. Undefined too, so an unset config limit passes straight in. */
  maxSteps?: number | undefined;
  /**
   * Your own reason to end a run early, such as `hasToolCall("done")`; the run
   * then ends as `stop`. The step limit is `maxSteps`, checked whatever this says.
   */
  stopWhen?: StopCondition | undefined;
  logger?: Logger;
  now?: () => number;
  newId?: (prefix: string) => string;
}

export interface Agent {
  readonly model: Model;
  readonly system: string | undefined;
  readonly instructions: string | undefined;
  readonly tools: ToolRunner;
  readonly compactor: Compactor | undefined;
  readonly maxSteps: number;
  /** Only what was given: a default made from `maxSteps` would keep the old limit in a copy. */
  readonly stopWhen: StopCondition | undefined;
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
    compactor: options.compactor,
    maxSteps,
    stopWhen: options.stopWhen,
    logger: options.logger ?? noopLogger,
    now: options.now ?? Date.now,
    newId: options.newId ?? defaultIdGenerator(),
  };
}
