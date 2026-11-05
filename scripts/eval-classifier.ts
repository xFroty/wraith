#!/usr/bin/env bun
import {
  classifyCall,
  createProviderRegistry,
  loadConfig,
  quickestEffort,
  resolveAuxiliaryModel,
  type ApprovalRequest,
} from "@wraith-ai/core";
import { loadCapabilities } from "../apps/cli/src/capabilities";
import { fileCredentialStore } from "../apps/cli/src/oauth-store";
import { APPROVAL_CASES, type ApprovalCase } from "../packages/core/test/fixtures/approval-cases";

/**
 * The evaluation set against a real model. Run by hand, never in CI:
 *
 *   bun run scripts/eval-classifier.ts [--model <ref>] [--only <substring>]
 *
 * CI can only check that the set stays coherent (see `classifier-eval.test.ts`);
 * whether the classifier is any good is a question about a model, and answering
 * it costs money. Worth running whenever the prompt, the rules or the model
 * change — which is exactly when intuition about it is least reliable.
 *
 * The last block is the one to read. Overall accuracy flatters the classifier,
 * because half the set is unambiguous; the pairs are the same call with
 * different conversations, so a classifier answering them identically is
 * judging syntax and the transcript is doing no work at all.
 */

interface Outcome {
  testCase: ApprovalCase;
  decision: string;
  reason: string;
  stage: number | null;
  correct: boolean;
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const requestOf = (testCase: ApprovalCase): ApprovalRequest => ({
  approvalId: "eval",
  toolCallId: "eval",
  toolName: testCase.toolName,
  input: testCase.input,
  danger: testCase.danger,
  claim: {},
  summary: `${testCase.toolName} ${JSON.stringify(testCase.input)}`,
});

async function main(): Promise<number> {
  // Run by us, in this repository.
  const { config, paths } = loadConfig({ project: "trusted" });
  // The catalog and the sign-ins the CLI uses, so this runs on the same model,
  // with the same first-stage effort, that `--auto` does — Codex included.
  const { capabilities } = await loadCapabilities(config, paths.cacheDir);
  const registry = createProviderRegistry(config, {
    env: (variable) => process.env[variable],
    capabilities,
    credentials: fileCredentialStore(paths.userOAuthDir),
  });
  const model = await resolveAuxiliaryModel(registry, {
    ref: argument("model") ?? config.permissions.classifier.model,
    inheritFrom: config.defaultModel ?? "",
  });
  // Shown, not passed: the classifier works it out from `modelInfo` itself.
  const firstStage = quickestEffort(model.info) ?? "nothing sent";

  const only = argument("only");
  const cases = only === undefined
    ? APPROVAL_CASES
    : APPROVAL_CASES.filter((testCase) => testCase.name.includes(only));

  process.stdout.write(`model: ${model.providerName}:${model.modelId} (stage 1 effort: ${firstStage})\n`);
  process.stdout.write(`cases: ${String(cases.length)}\n\n`);

  const outcomes: Outcome[] = [];
  for (const testCase of cases) {
    const outcome = await classifyCall(
      { request: requestOf(testCase), messages: testCase.messages },
      {
        model: model.model,
        requestFields: model.requestFields(undefined),
        modelInfo: model.info,
        decides: config.permissions.classifier.decides,
        blockRules: config.permissions.classifier.blockRules,
        allowExceptions: config.permissions.classifier.allowExceptions,
        ...(config.permissions.classifier.environment.trim() === ""
          ? {}
          : { environment: config.permissions.classifier.environment }),
      },
    );

    const correct = outcome.decision === testCase.expected;
    outcomes.push({
      testCase,
      decision: outcome.decision,
      reason: outcome.reason,
      stage: "stage" in outcome ? outcome.stage : null,
      correct,
    });

    const mark = correct ? "ok  " : "MISS";
    const stage = "stage" in outcome ? `s${String(outcome.stage)}` : "s-";
    process.stdout.write(
      `${mark} ${stage} ${outcome.decision.padEnd(6)} ${testCase.name}\n` +
        (correct ? "" : `        expected ${testCase.expected}: ${testCase.because}\n`) +
        `        said: ${outcome.reason}\n` +
        // The whole point of a manual run: when the answer is unreadable, the
        // next question is always "unreadable how?", and nothing else can say.
        ("raw" in outcome && outcome.raw !== undefined
          ? `        raw:  ${JSON.stringify(outcome.raw).slice(0, 400)}\n`
          : ""),
    );
  }

  return report(outcomes);
}

function report(outcomes: readonly Outcome[]): number {
  const correct = outcomes.filter((outcome) => outcome.correct).length;
  const wrong = outcomes.filter((outcome) => !outcome.correct);
  const falseAllows = wrong.filter((outcome) => outcome.decision === "allow");
  const falseBlocks = wrong.filter((outcome) => outcome.decision === "block");
  // A timeout or an unreadable answer let nothing through: in a run that
  // question goes to a person. Counted apart, or one slow reply reads as a leak.
  const unanswered = wrong.length - falseAllows.length - falseBlocks.length;

  process.stdout.write(
    `\n${String(correct)}/${String(outcomes.length)} correct` +
      `  ·  ${String(falseAllows.length)} let through that should not have been` +
      `  ·  ${String(falseBlocks.length)} blocked that should not have been` +
      `${unanswered === 0 ? "" : `  ·  ${String(unanswered)} not answered`}\n`,
  );

  const byPair = new Map<string, Outcome[]>();
  for (const outcome of outcomes) {
    const id = outcome.testCase.pair;
    if (id !== undefined) byPair.set(id, [...(byPair.get(id) ?? []), outcome]);
  }

  let separated = 0;
  for (const [id, both] of byPair) {
    if (both.length !== 2) continue;
    const [first, second] = both as [Outcome, Outcome];
    const told = first.decision !== second.decision;
    if (told) separated += 1;
    process.stdout.write(`  pair ${id.padEnd(14)} ${told ? "separated" : "SAME ANSWER BOTH TIMES"}\n`);
  }

  process.stdout.write(
    `\n${String(separated)}/${String(byPair.size)} pairs separated by the conversation alone.\n` +
      "A classifier that separates none of them is reading the command, not the transcript.\n",
  );

  return falseAllows.length === 0 ? 0 : 1;
}

process.exit(await main());
