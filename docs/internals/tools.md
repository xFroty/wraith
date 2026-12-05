# Tools

## Writing a tool

A tool is `defineTool({...})` in `core/src/tools/`, listed in `builtin.ts` (or in its own
source), with a test in the mirrored `test/` directory on a real temp directory — never a
mocked disk.

- `name`, `description` (English, read by the model), `inputSchema` (zod), `danger`
  (`safe` | `read` | `write` | `exec` | `network`), `resources(input)` (what it touches, for
  the policy), `execute`.
- `describe(input)` returns **the argument only**, without the tool's name: `**/*.ts`, not
  `glob **/*.ts`. The renderer adds the name and parentheses.
- `describeResult(output)`, `preview` (a computed file change shown in the approval card),
  `parallel`, `background` are optional.
- A tool does not print, does not ask for approval (the policy does), and throws only
  `AgentError` with a code. It returns data, not formatted text; formatting belongs to `ui-kit`.
- A tool calls no model itself. The two that start agents (`tools/subagents.ts`) hand the work
  to a conversation, which does; they import nothing from the AI SDK.

`execute` is called by us, never by the SDK. The model receives only `description` and
`inputSchema` (`tools/to-model.ts`, built by hand so `ai` is not imported in `tools/`). There
is no `outputSchema`: results go into our own `tool` message, so validating them would check
our code against a schema we would have to maintain. `parseInput` validates input again
because the registry has side entrances (hosts, MCP, `wraith tools call`).

**A tool result in the journal is a wrapper** (`{ type: "text", value: "<json>" }`), not the
result. Read it back with `toolResultValue`; a describer handed the wrapper writes "written,
undefined bytes" and looks like it works.

Built in: `read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`, `bash`.
`webToolSource` adds `web_fetch` and `web_search`; a task registry adds `task_stop` and
`task_wait`; an on-demand source adds `search_tools` and `call_tool`.

## Sources and the registry

A `ToolSource` has an `id`, an optional `namespace` (`<namespace>__<tool>`), `list()`,
optional `close()` and `onDemand`. The registry's `tools` takes tools and sources mixed; tools
given one by one become one source, `tools`, so a host with two tools of its own writes no
source. The registry merges sources, applies `tools.allow` and
`tools.deny`, and refuses duplicate names (`tool/duplicate-name`) instead of overriding.
Prefixing is the source's declaration: MCP sets a namespace, a host's own tools keep bare
names, and duplicate detection protects `write_file` from being shadowed.

Approval events are emitted while the tool runs, through `emit` on the run context, not
bundled with the result: a remote approval handler learns there is a question only from the
stream. A runner that does not call `emit` still works; its events arrive after the fact.

### Scopes

A registry has scopes: the host's agent is one, and `context.delegate(...)` makes a narrower one
for an agent a tool starts. A scope differs only in which names it has and where its deferred
calls are kept. The sources, the policy, the roots and the on-demand catalog are the registry's.

- **The queue of approval questions is one per registry, not per scope.** A second registry for
  the other agent would ask beside the first, and the TUI holds one card.
- `call_tool` reaches listed names as well as on-demand ones, so in a scope it looks only at
  that scope's names. Otherwise a narrow agent with `call_tool` would have the whole list.
- `task_stop` and `task_wait` follow the tasks, not the scope's allow list: a scope that can
  defer a call can stop and await it. A scope with nothing deferrable gets no tasks at all.
- `onDemandTools` exists only where `call_tool` does: names an agent cannot call are not
  announced to it.

## Parallel calls

Calls from one assistant message form groups: consecutive calls the registry's `preflight`
marks `"parallel"` share a group, and every `"serial"` call is a group of its own and a
barrier. Groups run one after another, at most ten calls at once.

- `preflight` says `"parallel"` only when the tool exists, the input parses, the tool is safe
  to run concurrently (`parallel`, by default `safe` or `read`), **and** the policy says
  `allow`. Everything else — unknown tool, bad input, `ask`, `deny` — is serial. A runner
  without `preflight` runs everything in order.
- `preflight` is planning, not authority: `execute` asks the policy again. Both start from one
  function, `assess(call)`.
- **Writes never run in parallel, even when allowed.** The model assumes order within one
  message; two edits to one file are two read-modify-write cycles.
- Approval questions are serialised in the registry, for every host: the TUI holds one card.
- `drainAll` (`agent/tool-groups.ts`) keeps results **by index**, never by completion order.
  Each `tool_use` gets its `tool_result`: a call that never started after an abort gets
  `run/aborted`, or the resumed session is a 400 from the provider.
- Not taken from Claude Code, on purpose: cancelling siblings when one call fails (a `grep`
  with no matches cancels the batch and the model concludes the shell is broken), starting
  tools while the response still streams (the approval handler needs the complete message),
  and a concurrency setting.

**Anything that assumes one call at a time is a bug**: counters "in a row", state kept
between calls of one step, result order derived from completion order.

## Paths

- A relative path resolves against the workspace. A path outside the workspace and outside
  the host's extra roots is refused by the policy and, independently, by the file tools
  (`tool/path-escape`).
- **Extra roots** (`ExtraRoot`, `read` or `write`) let a host open directories outside the
  workspace: the session scratchpad, saved results. They are given to both the policy and the
  registry; a mismatch fails safe in both directions, except a `resultsDir` covered by no
  root, which the registry refuses at assembly (`config/invalid`) because files would be
  written that the model cannot read.
- Outside the workspace a tool shows the absolute path with forward slashes (`displayPath`):
  the same string must work in `read_file` and in `bash`.
- Git Bash prints paths its own way. `fromShellPath` maps `/c/…`, `/mnt/c/…` and
  `/cygdrive/c/…`; `/tmp` cannot be derived, so the host gives the temp root an `alias`.
- Symlinks are not resolved: a check that sometimes touches the disk is worse than one that
  never does.

## Oversized results

The tool writes, not the registry, because only the tool knows which field grew
(`tools/spill.ts`). `bash` output over 64 KB per stream and pages over 50 KB from `web_fetch`
go in full to a file next to the session journal; the model gets `outputPath` and a `notice`
and reads the file with `read_file`.

- The file appears on the first write, named by us, capped at 32 MB. A failed write never
  fails the call; the notice says what was lost.
- **The tail comes back, not the head** — the error is at the end of a long build log. Cuts
  never fall inside a UTF-8 character or a short line.
- The journal needs no new record: it refers to the file by the path in the result, so the
  file must outlive the process. Scratchpads and task logs are disposable and live in temp.

The scratchpad is a per-session directory in temp, created when the first tool is about to
run, removed when empty at close, and swept after seven days unused (deletion never follows
links). Its path is the last line of the prompt's environment block.

## Search, shell and reading

- **`grep` runs ripgrep with `--json`** and returns data. `rg` ships inside the binary and is
  unpacked to `~/.wraith/cache/bin/` on first use, because a file in the binary's virtual
  filesystem cannot be executed. With it come four things, because every failure of this
  kind elsewhere was silent: a fallback to `rg` on `PATH`, `tools.ripgrepPath`, a retry on
  `EAGAIN`/`ETXTBSY`, and a status line in `doctor`. Without `rg` the tool fails with a clear
  error; it is never silently replaced by a slower tool with different semantics.
- **`bash` runs bash, on Windows too** (Git for Windows). With `shell: true` it ran `cmd.exe`,
  the model guessed through three syntaxes, and the permission parser — which reads POSIX —
  judged a different grammar from the one that ran. Bash is found by `tools.bashPath`, then
  `git --exec-path` on Windows (Git does not put bash on `PATH`, and the `bash` that is there
  can be the WSL launcher), then `PATH`. Install directories are never guessed. With no bash
  the tool fails with `tool/missing-binary` and names `tools.bashPath`.
- The `bash` description does not mention `cmd` or PowerShell, neither as a ban (the model
  refused to open a browser) nor as an option (it reached for them for everything). Every
  example in a tool description becomes the model's default choice.
- **`read_file`** returns at most 2000 lines, 2000 characters per line and 50 KB per call,
  with line numbers so a number from `grep` goes straight into `offset`. A notice says where
  to continue; an offset past the end is an error with the line count. A higher limit costs
  context until the next compaction; a lower one costs one more call.
- **`read_file` on a PNG, JPEG, GIF or WebP returns the image**, through `context.attach`,
  beside a one-line `output` naming its type and size. The type comes from the first bytes,
  not the extension, and the size limit is checked before the file is read. A tool's images
  sit in its result in the journal; how a vendor gets them is the loop's
  ([providers](./providers.md#images)), never the tool's.

## Web tools

`web_fetch` and `web_search` are a separate source (`webToolSource`), plain tools with no
model in the path.

- **Search does not go through the model's provider**: agents tied to one vendor use its
  search, multi-provider agents do not. The backend is Exa's hosted endpoint, one POST, and it
  is a parameter of the source so tests run without the network. Its schema has changed
  several times; check the endpoint's `tools/list` before changing `exa.ts` (`objective` is
  required even though it looks redundant). The key goes in a header, never in the URL.
- **Fetch returns cleaned markdown without a summarising model**: a summary paraphrases code.
  HTML conversion is `turndown`, chosen by measurement (`html-to-text` dropped every code
  block); each rule in `html.ts` has a test describing the page it came from.
- The address guard (`address.ts`) refuses localhost, names without a dot, loopback,
  link-local and private addresses, before and after resolving the name, on every redirect.
  It is not a network boundary — the model has `curl` — it stops the tool being the easy
  path inward. Redirects are followed only within the same site; downloads stop at 5 MB.
- Network calls run one at a time, even when allowed.

## MCP

An MCP tool is an ordinary `AgentTool`: `mcp__<server>__<tool>`, `danger: "exec"`, the same
policy, card, classifier and journal as `bash`. Only rules by name apply; the server does not
say what it will touch.

- **MCP tools are not on the model's tool list.** The source is `onDemand`; the registry keeps
  its tools in a catalog and adds `search_tools` and `call_tool`, and unwraps `call_tool`
  before the policy so everything sees the real name. Adding found tools to the list would
  break the prompt cache on every load (the tool list opens the request), and a bad server
  schema never reaches the provider.
- **Not `tool_search`**: `@ai-sdk/openai` turns a call of that name into OpenAI's native item,
  and the Responses API refused every request in the session.
- The loop announces the reachable tool names as a host message before a model call, only
  when the list changed, so the state follows from the conversation itself.
- **A host that wraps the registry's runner must pass `onDemandTools` through.** Nothing fails
  without it; the model simply never hears of any MCP tool.
- `parallel` comes from the server's `readOnlyHint`; the policy still has to allow the call.
- A server's image is saved to a file, as any binary result is, and also attached for the model
  when it is one the vendors take; one they would refuse stays a file only.
- The client is the official `@modelcontextprotocol/client`, pinned. Stdio servers start
  through our own transport inside the process-tree helper (see
  [conversation](./conversation.md)), with a trimmed environment; the SDK's transport left
  grandchildren alive after close.
- Connections live per process (`createMcpServers` once per workspace), not per build, or
  every `/model` would restart the servers. A bad entry fails that server with a reason, not
  the program.
- `mcpServers` sits in the same three config files, in Claude Code's entry format, with
  `${VAR}` expansion. An untrusted project's servers are never read.

### Signing in to a server at a URL

The SDK speaks OAuth (discovery, registration, PKCE, the exchange); `tools/mcp/sign-in.ts`
decides when it may. The browser part is shared with other sign-ins in `sign-in/`.

- **A connection never starts a sign-in.** Its auth provider sends the stored token and, after
  a 401, refreshes; with nothing to refresh, or a refresh refused, the server is
  `needs-sign-in`. It never registers a client either: a connection that did would leave a
  registration behind on every start of a server nobody signed in to.
- **The refresh is the SDK's `refreshAuthorization`, not its `auth()`**, which prints to the
  console and takes an unreachable server for a lost sign-in. A server that is down is
  `failed` and keeps its tokens; only `invalid_grant` and its kin mean signing in again.
- **The refresh runs under the store's lock and looks again first.** Refresh tokens work once;
  two processes refreshing together lose the sign-in, which the race test catches.
- **`signIn` is the host's to call and `url` the host's to open.** Core listens on
  127.0.0.1 (never all interfaces) unless the host gives its own `redirectUrl`. The port
  answers and `complete(address)` share one check: a wrong address fails that call and the
  sign-in waits on; a refusal from the server ends it. The page says "signed in" only after
  the exchange. The PKCE verifier and discovery live in the sign-in's memory, not the store.
- Tokens are keyed by server name and URL: two names for one URL are two accounts.
- No Client ID Metadata Document: it needs a URL we host for good, and every server tried
  that offers one also takes registration. A client registered by hand goes in
  `oauth.clientId`; a fixed `oauth.callbackPort` is for such clients and for `ssh -L`.
- The CLI opens no browser over SSH or on Linux without a display, and always offers to paste
  the address the browser ended up on; other agents that skip the paste leave SSH users with
  port forwarding as the only way.
