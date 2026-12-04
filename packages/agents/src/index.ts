/**
 * Ready-made agents: the core's blocks, put together for one kind of work.
 * Each preset only composes; behaviour it needs lands in the core first.
 */

export {
  CODING_AGENT_MAX_STEPS,
  createCodingAgent,
  type CodingAgent,
  type CodingAgentOptions,
  type ProjectConfig,
  type SkippedSetting,
} from "./coding-agent";
