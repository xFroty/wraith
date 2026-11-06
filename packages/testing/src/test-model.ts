import { type AgentLanguageModel, type Model, toModel } from "@wraith-ai/core";

/**
 * A scripted model as the `Model` a registry would hand out. The ids are fixed
 * because a session records them, and tests assert on the journal.
 */
export function testModel(languageModel: AgentLanguageModel, fields: Partial<Model> = {}): Model {
  return { ...toModel(languageModel), providerName: "stub", modelId: "vendor/model", ...fields };
}
