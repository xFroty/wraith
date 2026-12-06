# Providers, models, prompt cache and cost

## No model id in the code

The model catalog belongs to the provider and changes every week. Models are named in
config: profiles under `models.<name>`, and `defaultModel`. A reference resolves as a profile
name, then `provider:model`, then a bare id when exactly one provider is configured. It is
split on the **first** colon, so slugs keep their slashes.

Provider types: `openrouter`, `openai-compatible` (Ollama, LM Studio, vLLM, company gateways)
and `openai-codex` (a ChatGPT subscription). Another type is a `ProviderFactory` passed to
`registryFromConfig(config, { factories })`; from code, `fromAiSdk(name, sdk)` wraps any AI SDK
provider. Core does not change.

- **Factories load lazily** (`providers/factories/index.ts` maps names to `import()`), so the
  binary and the start do not pay for every vendor's SDK. That is why `registry.resolve()` is
  async. A failed import is `provider/load-failed` with a hint about the missing package.

## Providers and models as values

A `Provider` is `{ name, model(id) }`; a `Model` carries the SDK model, the profile's settings,
the catalog entry, prices, window and `requestFields(key)`. `createAgent`, the compactor, the
classifier and the titler all take a `Model`, so prices and cache fields cannot be forgotten
on the way. A bare AI SDK model is accepted and brings only its ids.

- **Only the model carries a window, prices or catalog facts.** The agent, the compactor's
  input, the classifier and the titler once took their own copies. An agent copied them from its
  model, so `createAgent({ ...agent, model: other })`, the obvious way to switch models, kept the
  old model's: the next turns were billed at its prices and compacted against its window, and
  nothing said so. A window or a price written by hand goes on the model
  (`.model(id, { contextLimit, pricing })`, a profile, or `fromAiSdk` for a bare SDK model),
  and travels with it.

- **The core's index never loads a vendor SDK.** The constructors (`openrouter()`,
  `openaiCompatible()`, `openaiCodex()`) live at subpaths (`@wraith-ai/core/providers/*`);
  importing one loads that vendor only. `layers.test.ts` walks the index's static imports.
- **Two registries, one `resolve`.** `createProviderRegistry(entries)` holds providers made in
  code; `registryFromConfig(config)` adds profiles, the default model, key origins and sign-in.
  Making either loads nothing. An entry may be `() => Promise<Provider>`; it is built on first
  use, once (`once()`: concurrent resolves share one build, a failed build is tried again).
- **A model is named after the reference it was resolved by**, and its `providerName` is the
  registry's key, not the provider's own name. The session records both, and a resume asks the
  same registry for them again.
- **A key is needed to build a model, not to list models.** Catalogs are public; requiring a
  key to discover models would be a circle.
- `reasoning` is the AI SDK's portable effort setting; `providerOptions` stays as the escape
  hatch for one vendor. `@openrouter/ai-sdk-provider` ignores the portable `reasoning`, so the
  OpenRouter factory maps it itself in a middleware. `@ai-sdk/openai` fits the portable level
  to its own model table and sends another one with only a warning (`none` becomes `low` on
  GPT-6 Astra), so the Codex middleware sends the level as `reasoningEffort`, which it takes
  as it is.
- `providers/errors.ts` turns a provider's 400 into "model X on Y rejected `temperature`". It
  works for every provider, including ones no catalog knows, which is what lets the catalog
  stay optional.

## The capability catalog

`ModelCapabilities` answers window size, output limit, prices, effort levels, tool support and
what the model takes in (`input`: text, image, pdf…), from [models.dev](https://models.dev). **It improves messages and never gates**: a model
released yesterday must be usable. Unknown means "don't know", not "no".

- Start never touches the network. Where the catalog is kept between runs is the host's (an
  optional `CapabilityStorage` port; the CLI keeps `~/.wraith/cache/models-dev.json`), refreshed
  conditionally by ETag, stale-while-revalidate. `capabilities.source: "off"` for closed networks.
  It is called storage, not cache, because "cache" here already means the provider's prompt cache.
- **The cache holds our projection, not the payload** — only configured providers and the
  fields we use. Widening the projection leaves old caches without the new fields, and a `304`
  keeps the old index forever while refreshing only its timestamp. **Every change to what is
  projected bumps `CAPABILITY_CACHE_VERSION`.** The cache also records the set of provider
  tables it was built for; a different set means stale.
- **The catalog knows tables, not providers.** Which table a provider reads, which of its rows
  the backend serves and whose window applies is the provider's knowledge, in
  `providers/catalog-view.ts`. The table is chosen by provider **type**: models.dev knows
  Codex models under `openai`.
- A snapshot of the catalog ships in the binary and the packages (`@wraith-ai/core/snapshot`), so
  a first run offline still knows windows and prices. It only adds knowledge. It holds the
  by-model view and, one file each, the tables of the built-in types (`BUNDLED_TABLES`,
  derived from the views). A table is needed, not just the by-model view: OpenRouter calls a
  model `anthropic/claude-haiku-5.5` where the canonical id is `…-5-5`, and a gateway's window
  is often not the vendor's.
- **A provider reads its own table by default.** `openrouter()` and `openaiCodex()` pass
  their bundled table as `capabilities` unless given one, so `.model()` knows the window
  without a catalog wired by hand. Each imports only its own file, so OpenRouter does not
  load OpenAI's rows. `registryFromConfig` without `capabilities` does the same by type
  (`bundledTableLoaders` in `snapshot/table.ts`), with a dynamic import when it first builds
  the provider, since it is in the main entry and does not know the config's types up front.
  `openai-compatible` has no table: its name is the user's, so a local model's window comes
  from `.model(id, { contextLimit })` or the profile. A bundled table is frozen at build
  time and holds two tables; the CLI and the preset still pass the cached models.dev catalog,
  which knows newer models and every table a config names.
- **The Codex window is kept by hand** (`CODEX_WINDOW`, `CODEX_WINDOWS` in
  `providers/catalog-view.ts`). The `openai` table gives the API window; the ChatGPT backend
  accepts far less, so compaction would start several times too late and the session would
  end in a backend error. It is an input limit, not input plus output. Erring low is safe
  (compaction comes earlier), erring high is not.

## Images

The log keeps one form, whatever the vendor: an image is a `file` part with base64 data, in the
user message or the tool result it arrived in. `imagesForModel` (`agent/request-images.ts`)
rewrites only what one request sends, so switching model mid-session breaks nothing:

- **A model the catalog says takes no images** gets a line in place of each one, saying it was
  left out. Only on the catalog's "no": a model it does not know gets the images, because
  gating on unknown would refuse yesterday's model.
- **An API with no room for an image in a tool result.** In Chat Completions a `tool` message is
  text only, and `@ai-sdk/openai-compatible` sends a `content` result through `JSON.stringify`:
  the model gets the base64 as text, with no error and at full token price. A factory for such
  an API sets `imagesInToolResults: false`, and the loop moves those images into a user message
  after the step's results. `openai-compatible` sets it; Responses (`openai-codex`) and
  OpenRouter take images in place.

**When adding a provider, check how its adapter sends a tool result with a `file` part before
leaving the flag off.** Nothing fails when it is wrong.

The size limit (`MAX_IMAGE_BASE64`, 5 MB of base64, and 8000 px a side) is Anthropic's, the
strictest; images are checked against it on entry, not resized.

## Choosing a model

- **The choice is global.** `Enter` in `/model` switches and writes `defaultModel` to the
  user's file, after a successful switch so a model that cannot be built never becomes the
  default; `Ctrl+S` switches for this session only. The picker never writes to a project: a
  project overrides the model only through its config. When a higher layer (project file,
  `WRAITH_MODEL`) hides the saved value, the front end says so in one line.
- **`wraith chat` starts without a model** and opens the picker instead of exiting; with no
  provider that can answer it opens "connect a provider", takes a key in a field or runs the
  Codex browser sign-in, and works without a restart (`Workspace.reload()`).
- **"There is a model" and "something can answer" are different questions.** A sign-in token
  is read at request time, not at build time, so the start asks the host about the status of
  the selected model's provider instead of trusting that the agent was built.
- **The session remembers model and effort** (`meta` records, outside the model's identity).
  Resume restores both; an explicit `--model` wins; a provider removed from config resumes
  the default model with a note.
- Effort precedence, most specific first: the turn, the session, the profile's `reasoning`,
  the host's `defaultEffort`, the provider's default.
- **Effort per turn without breaking the cache.** Changing a request's effort restarts the
  cache at every vendor. The loop stamps each assistant answer with the level it was made at,
  and for models on the allowlist (`TURN_EFFORT_MODELS`, one list in OpenRouter's ids) the
  factory renders changes as a `configuration_update` before the turn, purely from history,
  so the prefix is the same on every request and after resume. On OpenRouter the SDK strips
  everything but text from system messages, so the middleware inserts a sentinel and the
  factory's own `fetch` replaces it in the request body; this is the most fragile spot in the
  provider layer, and a request-body test guards it. Codex looks its models up as
  `openai/<id>` and needs no sentinel: `@ai-sdk/openai` turns an empty system message with
  `reasoningEffortUpdate` into the item itself. GPT-5.x on Codex is not on the list and
  changes by request.

## Prompt cache

Every step resends the whole history, so cost grows with the square of the conversation's
length. A cache read costs about a tenth of the input rate and also skips prefill. The cache
is on by default; providers that cannot cache ignore the setting.

**Layer 1 — a stable prefix, core's job.** No provider caches anything if the prefix moves:

1. History grows only by appending. Nothing is ever inserted before existing messages.
2. Tool declarations are byte-identical between steps and between processes: sorted by name,
   never in map-iteration order.
3. No clock in the system prompt. Anything that changes goes into the last message. The date
   in the host's environment block is fixed within a process and frozen by rule 6.
4. Tool choice, images and effort do not change mid-run (see per-turn effort above).
5. Compaction invalidates the prefix once — another reason to compact rarely and late.
6. **The system prompt is frozen per session.** The host rebuilds it at each start with
   things that change between processes (date, branch, directory listing), so the loop
   records the prompt it sent (`system` record) and reuses it on resume. A fresh one enters
   only where the cache is lost anyway: a model change or a compaction.

**Layer 2 — the signal, each factory's job.** The registry builds `CacheOptions` from
`config.cache` and `providers.<name>.cache`; nothing above the registry knows about caching,
and a factory that ignores the argument still works.

- **The routing key travels with each request, never on the model or the provider client.**
  One client and one model object serve many sessions; a key kept on either would send another
  session's id. A factory turns `CacheOptions` into `requestFields` — body fields and headers —
  and the run asks for them with its session's id, so one agent serves any number of sessions.
  Side mechanisms ask with keys of their own (`classifier:<id>`, `title:<id>`); the compactor
  shares the run's.
- OpenRouter: top-level `cache_control` (automatic breakpoints), `session_id`, and
  `usage: { include: true }` for the real cost.
- `openai-compatible`: `prompt_cache_key` per call, **only with `cache.dialect: "openai"`**.
  The same factory fronts vLLM, which rejects unknown fields with a 400.
- Never the `user` field: at OpenAI it tracks users and can lower the hit rate.
- TTL defaults to `1h`, not `5m`: a person approving a tool call sits between steps, and five
  minutes lapse regularly. In unattended runs `5m` can be cheaper; it is a setting.

**Layer 3 — measurable.** A prompt shorter than the model's minimum is not cached and nobody
reports it. `Usage` carries `cacheReadTokens` and `cacheWriteTokens` (unset, not zero, when a
provider does not report one). When reads stay at zero, first check which provider served the
request (`routedProvider` in the session's `meta`): traffic moved to a provider that never saw
the prefix.

## Cost

- **`inputTokens` includes tokens read from cache** (the AI SDK contract, confirmed on live
  traffic). The context meter takes `inputTokens` as it is; the bill must not, and prices
  `noCacheTokens`, `cacheReadTokens` and `cacheWriteTokens` separately. Pricing `inputTokens`
  at the input rate bills cache reads at full price. Both versions look identical and return
  a number.
- Money is integer micro-dollars (`costMicros`), never floats.
- **The provider's figure beats the estimate, and says so.** `costSource` is `provider` or
  `estimate` and reaches the UI, because an estimate shown as an invoice is worse than no
  number. OpenRouter returns `usage.cost`. **`cost_details.upstream_inference_cost` is added
  only when `is_byok` is true** — on an ordinary account it equals `cost`, and adding it
  doubles every bill. `is_byok` is read from the raw usage block; the normalised metadata
  drops it.
- **No price is not zero.** Without prices there is no `costMicros` and the UI shows `—`. Zero
  is true for Ollama and false for a company gateway.
- **Prices and windows from config beat the catalog** (`models.<profile>.pricing`,
  `models.<profile>.contextLimit`): a price written by hand states the bill this user actually
  gets, and a window the backend this user talks to; the catalog gives the public values of a
  model with the same name, and knows no local model at all.
- **Cost is frozen when recorded; reading only sums.** Re-pricing at display time changes the
  past when a price or the model changes.
- One door for spending: `addUsageRecord` in the loop. Compaction, the classifier and the
  title model all go through it; a call that bypasses it is a cost nobody sees.
- **An agent's tokens reach its parent's bill through that door too.** Its round is a task, and
  a tool tells its task what it spent (`context.task.spend`). A call that ended in the
  foreground carries the sum on its outcome; one that went to the background says it in the
  record of its ending, whichever way it ended, and the loop writes the `usage` record where
  that ending is delivered. The agent's own session holds the same tokens, so a session's
  total already includes its agents: never add the two.
- One function decides who priced a call (`priceCall`), and one list of usage fields exists
  (`normaliseUsage` in `events/types.ts`). Three hand-written copies drifted, and two of them
  silently dropped the cache counters.
- A run's `costMicros` is that run's cost only; a sub-agent's spending will be summed by its
  shared budget, not by a second "including children" field.
- The context meter's percentage is relative to the **compaction threshold**, not the raw
  window (`contextUsage()`, shared with the compactor). `run-start.contextLimit` and
  `step-finish.stepUsage` exist so a remote front end without the catalog can draw it.

## Codex through a ChatGPT subscription

`openai-codex` is its own type, not `openai-compatible` with another URL: the backend speaks
only the Responses API, the credential is a token that expires, and the backend wants a
differently shaped request (one middleware in `factories/openai-codex.ts`).
`@ai-sdk/openai` is pinned to an exact version: a caret range would let an update pull in a
second copy of the provider types that `ai` depends on.

- **Allowed use is one person, own account, own limits.** The CLI and TUI, yes; a server
  serving many users on one subscription, or a multi-tenant library, no. This does not
  generalise: "provider with OAuth" is not a category here.
- Credentials live in `~/.wraith/oauth/<provider>.json` behind a `CredentialStore` port, not
  in `credentials.json` (which `loadConfig` reads once; a token must be read per request).
  `fileCredentialStore` is in core, so a library host gets the lock without writing one.
- The token is kept under the provider's **name**, not its type. `wraith login codex` adds an
  entry named `codex`, and `openaiCodex()` is named `codex` by default, so a provider made in
  code reads the CLI's sign-in; under its old default, `openai-codex`, it read a file nobody
  wrote.
- `registry.signIn(name)` and `openaiCodex().signIn()` start the same `SignIn` as an MCP
  server's (see [tools](./tools.md)), through `startProviderSignIn`: core listens on port
  1455, the only redirect the Codex client takes, and the host opens the page.
  `registry.needsSignIn(name)` is what the CLI's provider list asks; it knows a provider
  signs in from its loader, without loading the method. A taken port leaves a pasted answer, and a bare code is taken too, since that is
  sometimes all the page shows.
- **The store has a file lock from day one.** The refresh token is single-use; two processes
  refreshing at once lose the sign-in, and a server may revoke the winner's token too. Under
  the lock the store re-reads the file and refreshes only if the token is still stale; a
  failed refresh never deletes the file. Four other agents' bug trackers have this race.
