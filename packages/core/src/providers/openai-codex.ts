// A subpath of its own: importing it loads the vendor's SDK, the core's index never does.
export {
  CODEX_PROVIDER_NAME,
  openaiCodex,
  type CodexProvider,
  type OpenAICodexOptions,
} from "./factories/openai-codex";
