/**
 * Three permission modes — ask, auto, yolo — put together from the core's parts.
 *
 * The core has no mode to switch, on purpose: "auto" approves edits in one
 * agent, approves everything in another, and hands the question to a model in a
 * third. What it owns are the parts whose rules break in silence —
 * `createLayeredPolicy`, `chainApproval`, `createClassifierApproval` — and what
 * is left is a dozen lines that are your application's decisions. This is how
 * ours makes them. Three are marked, because each one compiles and passes when
 * it is done the other way:
 *
 *   (1) the mode is read when a call needs deciding, never captured
 *   (2) the classifier is built once, for every mode that could need it
 *   (3) `yolo` is a policy and a launch-time decision, not a handler saying yes
 *
 * Run it with:  bun run examples/approval-modes.ts "delete the build output" auto
 */

import { createInterface, type Interface } from "node:readline/promises";
import {
  agentForModel,
  builtinToolSource,
  chainApproval,
  createClassifierApproval,
  createLayeredPolicy,
  createPermissionPolicy,
  createProviderRegistry,
  createSession,
  createToolRegistry,
  loadConfig,
  resolveAuxiliaryModel,
  run,
  type AgentEvent,
  type ApprovalHandler,
  type Config,
  type PermissionPolicy,
  type PermissionPolicyInput,
  type SessionPermissions,
} from "@wraith-ai/core";

/**
 * Who answers a permission question. Not the core's `PermissionMode`: that is a
 * policy setting with a `deny` value, this says which handler is in the chain.
 */
export type Mode = "ask" | "auto" | "yolo";

const MODES: readonly Mode[] = ["ask", "auto", "yolo"];

export interface LaunchModes {
  initial: Mode;
  /** Everything a keystroke may switch to. Never widened after launch. */
  reachable: readonly Mode[];
}

/**
 * (3) Where this process starts and what it can reach, decided once.
 *
 * `yolo` is in the set only when a flag or the config file put it there, so no
 * keystroke and no answer at a prompt arrives at it: a blanket approval one key
 * away is `--yolo` reached by accident, with no trace of where it was decided.
 *
 * `classifier.enabled` becomes the *starting mode* instead of being read again
 * when the chain is composed. With two roads to "a model answers", a status
 * line says `ask` while one does, and switching to `ask` turns nothing off.
 */
export function launchModes(permissions: Config["permissions"], flag?: Mode): LaunchModes {
  // A file that says yolo leaves nothing to switch to: every mode would run
  // the policy that passes everything, and only the label would change.
  if (permissions.mode === "yolo") return { initial: "yolo", reachable: ["yolo"] };

  const initial = flag ?? (permissions.classifier.enabled ? "auto" : "ask");
  return { initial, reachable: initial === "yolo" ? MODES : ["ask", "auto"] };
}

export interface ComposeOptions {
  /** `config.permissions`. */
  permissions: PermissionPolicyInput;
  cwd: string;
  /** (1) Asked on every call. Hand over a function, not the value it returns. */
  mode: () => Mode;
  /** (2) Built by the caller, once. Absent when `auto` cannot be reached. */
  judge?: ApprovalHandler | undefined;
  /** The last link: a terminal prompt, a card, a promise a server leaves pending. */
  human?: ApprovalHandler | undefined;
  /** Rules this session added — "always allow this command" — read like the mode. */
  grants?: () => SessionPermissions | undefined;
}

export interface PermissionParts {
  policy: PermissionPolicy;
  /** Absent with neither a judge nor a person: an "ask" is then a refusal. */
  approval?: ApprovalHandler;
}

/**
 * The policy and the handler one registry is given, for all three modes.
 *
 * Composed once per agent. Switching mode afterwards is an assignment to
 * whatever `mode()` reads — no second registry, which matters because building
 * one closes the registry the running turn is using.
 */
export function composePermissions(options: ComposeOptions): PermissionParts {
  const { permissions, cwd, judge, human } = options;

  // The file's rules plus this session's. The merge is the core's because its
  // rule — session rules are added, never put in place of the file's — is one a
  // host gets backwards without a single failing test.
  const configured = createLayeredPolicy(permissions, () => options.grants?.(), { cwd });

  // (3) `yolo` skips the check, so it is a policy. A handler that says yes to
  // everything lets the same calls through and signs each one in the log as a
  // person's approval. What it skips is this application's decision: asked for
  // by flag, the rules go too — the flag means "skip the check", not "check
  // against a friendlier table" — while a config file saying yolo keeps its
  // rules, because a `deny` somebody wrote down means never. Paths outside the
  // workspace stay refused either way; no policy can lift that.
  const bare = createPermissionPolicy({ mode: "yolo", rules: [] }, { cwd });
  const unchecked = permissions.mode === "yolo" ? configured : bare;

  const policy: PermissionPolicy = {
    // (1) Two immutable policies, and the live one chosen per call.
    //
    // A host that wants `auto` to mean more — searching the web without a
    // verdict, say — builds a third policy with that one rule added and picks
    // it here while the mode is auto. That is why this is not a core function.
    decide: (query) => (options.mode() === "yolo" ? unchecked : configured).decide(query),
  };

  // Cheapest first, person last. An answer ends the chain — a refusal too: it
  // goes back to the model as a tool result. Only silence reaches the person.
  const chained = chainApproval(judge, human);
  if (chained === undefined) return { policy };

  return {
    policy,
    // (1) again: whether the judge is in the chain is read when the question
    // arrives, so a switch lands on the very next call of the same turn.
    approval: (request, context) =>
      judge !== undefined && options.mode() === "auto"
        ? chained(request, context)
        : (human?.(request, context) ?? Promise.resolve(undefined)),
  };
}

export async function main(prompt: string, flag?: Mode): Promise<void> {
  const cwd = process.cwd();
  const { config } = loadConfig({ cwd, project: "trusted" });

  const providers = createProviderRegistry(config, { env: (variable) => process.env[variable] });
  const session = createSession(`session-${String(Date.now())}`);
  const model = await providers.resolve(config.defaultModel);

  const modes = launchModes(config.permissions, flag);
  // In a real front end this is state a key moves. Here it is one variable.
  let mode = modes.initial;

  // (2) The judge is built here, once, whenever `auto` can be *reached* — not
  // when it is current, and not again on a switch. A switch must not leave the
  // next question waiting on a model being resolved; and the judge counts its
  // own refusals (three in a row or twenty in all, then a person is asked)
  // inside this closure, so one rebuilt per switch is a count that two
  // keystrokes clear.
  let judge: ApprovalHandler | undefined;
  let judgeProblem: string | undefined;

  if (modes.reachable.includes("auto")) {
    try {
      const settings = config.permissions.classifier;
      const judgeModel = await resolveAuxiliaryModel(providers, {
        ref: settings.model,
        inheritFrom: model.ref,
      });

      judge = createClassifierApproval({
        model: judgeModel.model,
        // Its own key, so the judge and the run do not evict one another from
        // the provider's prompt cache.
        requestFields: judgeModel.requestFields(`classifier:${session.id}`),
        // So the quick first stage asks for an effort this model has.
        modelInfo: judgeModel.info,
        decides: settings.decides,
        onUnsure: settings.onUnsure,
        escalateAfter: settings.escalateAfter,
        blockRules: settings.blockRules,
        allowExceptions: settings.allowExceptions,
        ...(settings.environment.trim() === "" ? {} : { environment: settings.environment }),
      });
    } catch (error) {
      // Fatal only for a run that needs it now. One that merely could switch
      // keeps the reason and says it where the switch is offered: an option
      // that silently does nothing is worse than one that says why it cannot.
      if (mode === "auto") throw error;
      judgeProblem = error instanceof Error ? error.message : String(error);
    }
  }

  // One reader for the whole run, on stderr: stdout is the answer, and may be
  // going to a file.
  let terminal: Interface | undefined;

  // The person, when there is one. With no terminal there is nobody to ask, and
  // leaving the handler out is the honest way to say so: the refusal is then
  // recorded as `unattended`, never as somebody's "no".
  const human: ApprovalHandler | undefined = !process.stdin.isTTY
    ? undefined
    : async (request) => {
        // Offered only where it means something. In `auto` this question is
        // here *because* the judge did not settle it. And nothing typed here
        // leads to `yolo` (3).
        const handOver = mode === "ask" && judge !== undefined;
        const choices = handOver ? "[y/N/a = yes, and let the model decide from here]" : "[y/N]";

        terminal ??= createInterface({ input: process.stdin, output: process.stderr });
        const answer = (
          await terminal.question(`\nallow ${request.toolName}: ${request.summary}? ${choices} `)
        )
          .trim()
          .toLowerCase();

        if (answer === "a" && handOver) {
          // The whole of a mid-turn switch. Nothing is rebuilt, and the next
          // call of this same turn already goes to the judge (1).
          mode = "auto";
          return { decision: "approved", reason: "approved, and handed over to the classifier" };
        }

        // Anything that is not clearly a yes is a no.
        return answer === "y" || answer === "yes"
          ? "approved"
          : { decision: "denied", reason: "declined at the prompt" };
      };

  const { policy, approval } = composePermissions({
    permissions: config.permissions,
    cwd,
    mode: () => mode,
    judge,
    human,
  });

  const tools = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd,
    policy,
    ...(approval === undefined ? {} : { approval }),
    deny: config.tools.deny,
  });

  process.stderr.write(
    `mode: ${mode} (can reach: ${modes.reachable.join(", ")})` +
      `${judgeProblem === undefined ? "" : ` — no classifier: ${judgeProblem}`}\n`,
  );

  try {
    const agent = agentForModel(model, { tools, maxSteps: config.limits.maxSteps });
    const stream = run(agent, { session, prompt });

    let next = await stream.next();
    while (!next.done) {
      render(next.value);
      next = await stream.next();
    }
  } finally {
    terminal?.close();
    await tools.close();
  }
}

/** Who decided, and why: the only way to tell the three modes apart afterwards. */
function render(event: AgentEvent): void {
  switch (event.type) {
    case "text-delta":
      process.stdout.write(event.text);
      break;
    case "tool-approval-resolved":
      process.stderr.write(
        `\n[${event.decision} by ${event.decidedBy}${event.reason === undefined ? "" : `: ${event.reason}`}]\n`,
      );
      break;
    case "tool-error":
      process.stderr.write(`\n✗ ${event.toolName}: ${event.error.message}\n`);
      break;
    default:
      break;
  }
}

if (import.meta.main) {
  const [prompt, flag] = process.argv.slice(2);
  await main(
    prompt ?? "list the files in this directory",
    MODES.find((candidate) => candidate === flag),
  );
}
