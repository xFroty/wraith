// A subpath of its own: importing it loads the vendor's SDK, the core's index never does.
export { openaiCompatible, type OpenAICompatibleOptions } from "./factories/openai-compatible";
