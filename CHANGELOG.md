# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.8] - 2026-12-25

### Changed

- Show estimated input in the status bar before a reply and switch to API input
  when available. Hover to see token counts and the VS Code input budget.
- Improve extension estimates for long Chinese text, mixed code and tool results
  on GenStudio Cloud with `qwen4-max` over Chat Completions. Local still uses its
  own tokenizer for message compaction.
- Reduce overestimation of registered tool definitions when Local counts tokens
  for `qwen4-max` with Chat Completions on GenStudio Cloud. The Copilot harness
  uses its own estimator.
- Allow longer text replies from `qwen4-max` in Copilot chats on GenStudio Cloud
  with Chat Completions. Automatic allows up to 64K when space permits. Choose
  32K to keep the earlier cap, or up to 256K for longer replies. VS Code still
  normally reserves 32K for output. With thinking off, output is capped at 128K.
- Use a maximum 1,000,000-token window for this route. Respect the input limit for each
  thinking mode and lower the output cap on measured near-full continuations.
  Request diagnostics flag inputs near the limit and explain how to recover after a rejection.
  Both Local and Copilot summary requests are identified separately from regular chat on this route.

### Fixed

- Report the total token count alongside input and output counts so the Local harness
  can read usage for completed turns. Copilot continues to receive separate counts.
  Cached input and reasoning tokens are counted only once.
- Report measured usage when a text reply reaches its output limit and the service
  supplies final counts. Keep the response marked incomplete and exclude its
  unfinished reasoning from history.
- Restore the reasoning of a retained reply when Copilot compacts a conversation
  and skips a large user message between shorter prompts.
- Restore reasoning for verified replies and tool calls retained after Local applies
  a background summary with `qwen4-max` on GenStudio Cloud Chat Completions.
  If a request exceeds the input limit after a tool result, suggest reading a smaller excerpt.

## [0.7.7] - 2026-12-24

### Changed

- Report completed turns’ token counts to the VS Code Copilot harness so it can use
  measured input and output when estimating context. Cached input and reasoning stay
  within the reported totals. Multi-request Gemini continuations keep local billing
  totals separate from the host's context estimate.
- Limit regular Chat Completions replies to the advertised budget, honoring lower
  host or user limits. The model picker now shows the effective ceiling and an Automatic option.
- Show Chat Completions cache reads, writes and the five-minute and one-hour write
  breakdown when reported. Diagnostics distinguish requested cache settings from
  returned usage. The default caching policy is unchanged.

- Show summary requests, compacted history, input and output limits, and replay
  coverage in diagnostics. Include thinking tokens when Messages reports them.

### Fixed

- Correct the Chat Completions controls for `kimi-k3.1-pro`. Thinking is always on.
  Ignore old thinking switches and unsupported `Medium` effort selections while
  preserving saved reasoning. For initial and revised Copilot titles only, use
  `Low` effort and allow up to 256 tokens for reasoning and title text combined.
  Diagnostics show both Copilot's 32-token limit and the limit sent to the model.
- Disable thinking for recognized Copilot title requests on supported Qwen Chat
  Completions models so the 32-token budget goes to the title. Keep chat settings
  unchanged. Discard incomplete titles and log title failures separately without
  interrupting the conversation.
- Restore reasoning for retained replies, tool calls and their follow-ups after
  automatic compaction across Chat Completions, Messages, Responses and Gemini.
  Match the exact summary and original turn in the same session. Skip ambiguous
  matches, changed tool results and history replaced by the summary.
- Handle consecutive compactions when Copilot keeps a pending prompt both in
  the summary's user list and as a separate message.
- Report missing Gemini tool signatures before sending a request. Group duplicate
  warnings from Copilot retries while allowing newly available signatures to recover.

## [0.7.6] - 2026-12-24

### Changed

- Identify which test request timed out and whether it reached the HTTP headers, the first
  streaming event or the end marker. Diagnostic reports include per-request deadlines on
  timeouts and the timing of the first and last observed streaming events for probes.
- Distinguish rate limiting from exhausted credit on HTTP 429. Honor retry delays of up to
  ten seconds, use exponential backoff with jitter when no valid delay is available,
  and let users cancel the wait. The default remains three attempts including the first.
- Check provider error codes and types before interpreting ambiguous quota messages.
  Recognize temporary limits that reset, insufficient funds, low credit and usage limits.
  Connection and tool tests show the same 429 guidance without retrying the probes.
- Reuse the serialized request, including tool results and reasoning history, across transport
  retries. Suppress repeated Copilot callbacks after a terminal failure in the same identified
  chat and extension host for up to 30 seconds or five callbacks, whichever comes first.
- Show the outcome of retries in diagnostics. Copied reports include per-attempt trace IDs
  when available, the reason for retrying or stopping, and the source of the planned delay.

## [0.7.5] - 2026-12-23

### Changed

- **GenStudio: Show Diagnostics** now explains why it cannot compare two Anthropic Messages
  requests in the same chat. If the service reports a cache read before the extension has a
  local comparison, the report explains that another chat may have populated the cache.
- **GenStudio: Copy Diagnostic Report** now lists the cache breakpoint locations for Messages
  chats and indicates whether the HTTP `session-id` header and `metadata.user_id` were present.
  The report omits both values. These details also survive a reload for saved failures.
- Added regression coverage for Claude requests across chats and provider reloads. The extension
  keeps the same request format, cache lifetimes and session handling. No settings changes are needed.

## [0.7.4] - 2026-12-22

**Upgrading from 0.7.3?** Reload each open VS Code window. Keep your provider groups and API keys.
New replies can build up reasoning history. The extension cannot recover reasoning that was never saved.

### Fixed

- Enable thinking and restore reasoning from ordinary replies and tool calls over Chat Completions on
  GenStudio Cloud for `deepseek-v4.1-flash`, `deepseek-v4-pro-0813`, `deepseek-v4-pro`, and `mimo-v2.6-pro`.
  The previous family rule could turn off thinking on the first two even when the picker showed **Enabled**.
- Enable thinking and restore thinking blocks and signatures for `deepseek-v4.1-flash-1017` over Messages
  on GenStudio Cloud. Continue the conversation when a reply contains no thinking block.
- Recognize tool calling when switching Kimi K3 or K3.1 Pro to Messages on GenStudio Cloud.
  The default protocol for each model stays the same.

### Added

- Restore signed thinking from replies and tool calls on GenStudio Cloud for Claude Fable 5 and 5.1,
  Opus 5, Opus 4.6–4.8 and Sonnet 4.6 over Messages. These Claude 4 models now use adaptive thinking
  by default. The extension respects your choice to disable it.
- Set `genstudio.claudePromptCacheTtl` to `"1h"` to request one-hour prompt caching for Claude over
  Anthropic Messages. The default remains `"5m"`. Diagnostics show the requested lifetime, cache read
  tokens and, when available, separate write counts for each lifetime.
- Use `qwen4-max` with Agent tools. Chat Completions is the default and retains reasoning across turns.
  Messages and Responses are also available. Replay diagnostics now count plaintext Responses reasoning.
- Review affected models before restoring recommended thinking settings for a legacy user rule.
  The extension leaves settings files untouched and honors workspace overrides.
- Check the effective thinking mode, matching rule and source in model details and request diagnostics.
  The picker hides controls that a rule or a service restriction would override.

## [0.7.3] - 2026-12-21

**Upgrading from 0.7.2?** Run **Developer: Reload Window** in each open VS Code window.
You can keep your chats, provider groups and API keys. Claude replay starts with replies
saved by 0.7.3. The extension cannot recover signatures that earlier versions did not save.

### Added

- Resume Claude Opus 5.5 and Sonnet 5.5 chats over Anthropic Messages on the default GenStudio
  endpoints. For matching replies and tool calls, the extension restores signed thinking blocks
  and redacted blocks in their original positions. Editing a message prevents reuse of signatures
  for later replies. Changing the system instructions, tool definitions or tool choice also
  prevents reuse.
- Restore ordinary replies as well as tool calls over Messages for Kimi K3, K3.1 Pro,
  MiniMax M4 and M2.7. The extension keeps thinking blocks with or without signatures
  and sends tool definitions in a consistent order after restart. Older chats can continue
  with previously saved tool turns. Missing ordinary thinking cannot be reconstructed.
- Use **GenStudio: Show Diagnostics** to compare requests for any model using Anthropic Messages.
  Check replay counts separately for ordinary replies and tool calls.
  Check cache reads and writes, the request interval and changes to the conversation prefix.
  A zero read alone cannot establish why the service missed the cache.
  **GenStudio: Copy Diagnostic Report** includes the comparison.
- Compare requests across reloads using locally encrypted fingerprints, timestamps and message
  counts. The extension keeps up to 50 sessions and prunes entries at 24 hours. Memory-only mode
  limits comparisons to the current window. **GenStudio: Clear Diagnostic History** removes saved
  comparisons.

### Fixed

- Messages diagnostics distinguish signed thinking blocks with empty text from blocks with
  both text and a signature. An empty signed block counts toward Claude replay coverage.
- **Test Tool Calling** uses the same signature checks as chat for these Claude models.
  It skips unsigned thinking and preserves signed blocks even when their text is empty.

## [0.7.2] - 2026-12-21

**Upgrading from 0.7.1?** Run **Developer: Reload Window** in each open VS Code window.
Your provider groups, API keys and chats stay in place. If a reply stops while an Agent is working,
check which tools already ran before repeating the request.

### Added

- Select **Copy Diagnostic Report** in a chat or test failure notification to copy a redacted
  summary of that request. Check the HTTP status and available trace IDs for each attempt,
  along with stream completion, tool handoffs, retries and reported token counts.
- Find recent requests in **Show Diagnostics**. After restarting VS Code, you can still review
  up to 10 failed or incomplete requests from the last seven days. The extension encrypts these
  summaries locally for your VS Code profile. Use **Clear Diagnostic History** to remove them.
- Choose **Test Tool Calling** in **Test Model Connection** to check a simulated round trip on
  eligible models. The report shows whether the model requested the tool and how it handled the
  result. The test can issue two billable requests and runs no real tools.
- Opt in to short buffering or exact text matching for Gemini tool calls. Neither is enabled by default.

### Changed

- For Claude over Anthropic Messages, the extension sends tool definitions in a consistent order,
  even when VS Code lists them differently after a reload. It marks tools, system instructions
  and recent user messages or tool results for prompt caching. Actual reuse depends on the service
  and how much of the request stays the same.
- A complete Gemini reply missing its first required tool signature can be retried once before
  any output is delivered, within the retry limit. Failed responses stay out of replay history.
  The extension distinguishes missing historical signatures from invalid incoming calls and
  offers diagnostic actions. It never moves signatures between parts.
- Stop when delivery to Copilot cannot be confirmed. Check the chat before repeating a tool action.

### Fixed

- Anthropic Messages requests now include all separate system instructions supplied by VS Code
  in their original order. Earlier versions could drop these instructions during request preparation.
- If GenStudio Cloud returns HTTP 400 for a signed empty text block in a regular Gemini reply,
  the extension can retry once without those blocks. After a successful retry, it skips only
  the block identified in the error on later requests in the same chat. Reloading the extension
  clears this decision. Tool signatures and local history stay intact. Diagnostics distinguish
  these skips from blocks omitted during a new retry.
- When a previous Gemini tool signature is missing, both the chat error and the notification
  ask you to check earlier tool results before starting a new chat.
- If a signature retry fails with an HTTP error, the notification offers help for that error,
  including how to check API access, restore quota or handle rate limits.

## [0.7.1] - 2026-12-19

**Upgrading from 0.7.0?** Reload each open VS Code window. Your provider groups, API keys and chats
stay in place. New Copilot reasoning records can follow a conversation across windows. Existing
encrypted records stay in their original workspace. If a model requires unavailable reasoning
from an earlier tool call, start a new chat.

### Added

- Use native Gemini streaming on GenStudio Cloud. The extension applies model-specific thinking
  levels and output limits, pairs parallel tool results with their calls and restores
  `thoughtSignature` on the original parts. Tools can return PNG, JPEG and WebP images to models
  that accept image input.
- Request longer Gemini 4 replies with `genstudio.gemini.longDecodeMaxTokens` on endpoints that
  support continuation. This option is off by default and can generate multiple billable requests.
- Run **GenStudio: Show Diagnostics** to check model discovery and reasoning replay locally.
  Run **GenStudio: Test Model Connection** to send a short, potentially billable request after
  confirmation. Open either command from the Command Palette or the **Models** view.

### Changed

- Supported GPT models on GenStudio Cloud now default to Responses with Agent tools and encrypted
  reasoning replay. Switching protocols updates tool availability in the picker and **Models** view.
  Your explicit protocol and tool settings still take priority.
- Requests for the same conversation keep an opaque `session-id` across restarts. Supported GPT
  models on GenStudio Cloud also send a separate `prompt_cache_key` over Responses.
- **GenStudio: Manage Thinking Replay Cache** lets you choose between Copilot sessions across the
  current VS Code profile and records in the current workspace before clearing history.

### Fixed

- Restored matching reasoning when another VS Code window handles a request in the same identified
  Copilot conversation. This works with local encrypted storage across Chat Completions, Anthropic
  Messages, Responses and Gemini.
- Messages diagnostics now exclude replies that originally had no reasoning even after parallel
  tool results are grouped into a single message.

### Removed

- Removed the deprecated Chat Participant. Use **Models** to inspect and refresh the model list
  and the new commands above to troubleshoot a connection.

## [0.7.0] - 2026-12-18

**InfiniAI Provider for Copilot is now GenStudio Provider for Copilot.**
Keep your existing provider groups, API keys and keyboard shortcuts. Use
`@genstudio /doctor` in Chat to check the active configuration.

### Added

- Resume a conversation after restarting VS Code with reasoning from both
  ordinary replies and tool calls. GenStudio Cloud includes replay settings
  for `kimi-k3`, `kimi-k3.1-pro` and `deepseek-v4.1-flash-1214` over Chat
  Completions and for `glm-5.3` and `glm-5.4` over Anthropic Messages.
  Messages preserves the order of thinking blocks and their signatures.
- Choose **OpenAI Responses** for models that support it. The extension sends
  stateless requests and replays matching output items from completed responses,
  including summaries and `encrypted_content` when available.
- Use **GenStudio: Manage Deployments and Accounts** to connect another
  gateway or account. Each deployment has its own API key and model protocol
  choices in VS Code SecretStorage. The **Models** view shows the selected
  protocol, capability sources and token limits.
- Use **GenStudio: Manage Thinking Replay Cache** to inspect local reasoning
  history, clear it for one model or the whole workspace, or switch to
  memory-only storage. `@genstudio /doctor` reports what the extension
  restored for the latest request and whether the request succeeded.
- Review prompt cache reads, writes, read share, coverage and first-token
  latency by model and protocol in **Usage**.

### Changed

- **Upgrade note** — The extension encrypts local reasoning history by default.
  As each workspace opens, it removes the old plaintext cache. Your VS Code
  chats remain available. If a model requires reasoning from a previous tool
  call that is no longer available, start a new chat.
- Use `genstudio.*` for new settings. Existing `infiniai.*` settings still
  apply unless you explicitly set the corresponding GenStudio value at the
  same scope. Use `genstudio.gatewayUrl` to set one gateway for default
  groups. The extension ignores gateway and routing overrides in workspace
  settings. Move trusted overrides to User Settings.
- The extension now distinguishes built-in thinking defaults from your own
  `genstudio.disableThinkingForModels` rules. An explicit rule still disables
  thinking even if the model has built-in replay support.

### Fixed

- Anthropic Messages now sends parallel tool results from one turn together
  in a single user message, matched by call ID. Sequential calls stay separate.
- Restoring reasoning now handles parallel tool searches and cases where
  Copilot moves an unchanged MCP tool list or adds code search help on restart.
  The extension skips ambiguous matches.
- Input and output budgets now fit within the model’s context window.
  The output reserve is capped at the smallest of 25% of that window,
  32,768 tokens and the provider’s output limit.

## [0.6.14] - 2026-09-22

### Changed

- The thinking replay cache now persists as an append-only JSONL file
  (`thinking-replay-v2.jsonl`): committed turns append one line instead of
  rewriting the whole store on every commit, torn trailing lines from a crash
  are ignored on load, and the file is compacted at startup, on eviction, and
  after 1024 appended lines. An existing `thinking-replay-v1.json` cache is
  migrated once and removed.
- Replay cache limits are relaxed for long preserved-thinking sessions:
  time-to-live 24 hours → 7 days, total size 2 MB → 16 MB, entry count
  500 → 2000.
- Parallel tool calls of one assistant turn now share a single replay entry
  (`callIds`) instead of duplicating the reasoning payload per call id, so the
  byte budget and the persisted file count each turn's reasoning once; shared
  entries are evicted atomically with all their call ids.

### Added

- The `@infiniai /doctor` chat command now reports the thinking replay cache:
  active mode with its persistence/privacy implication (`localPlaintext`
  persists reasoning text unencrypted; `memory` writes nothing to disk), entry
  count and size, and how to switch modes or clear the cache.
- Model picker tooltips mention that the thinking replay cache is stored as a
  local plaintext file by default and can be kept off disk via
  `infiniai.thinkingReplayStore`.

## [0.6.13] - 2026-09-22

### Changed

- Advertised and default-request `maxOutputTokens` is now capped at a practical
  32768 (`PRACTICAL_MAX_OUTPUT_TOKENS`). Catalog entries such as `kimi-k3`
  publish an output ceiling equal to the whole context window, which made the
  advertised `maxInputTokens + maxOutputTokens` ≈ 2× the real window — breaking
  consumers that derive a context window by summing the two (the VS Code
  agents-window BYOK bridge, pushing its compaction trigger past the real
  window) and inflating the Anthropic route's mandatory default `max_tokens`
  (the OpenAI route sends no `max_tokens` by default, so its wire shape is
  unchanged). Explicit per-model configuration can still select the provider's
  full output ceiling; the configuration schema and request-time clamp now use
  the raw catalog limit. See
  `reports/infiniai-token-budget-output-cap-20260922.md`.

### Added

- Self-serve gateway diagnostics in the InfiniAI output channel: every request
  now logs the gateway trace identifiers (`traceresponse`, `x-maas-request-id`)
  at info level, and every completed response logs the `model` value reported
  by the response body (`Response body model=... requestedModel=...`, with an
  explicit `<absent>` marker when the body carries none) so users can tell
  which backing deployment served them without any extra tooling.
- HTTP errors surfaced to the chat UI now append the gateway trace context
  (`[traceresponse=... x-request-id=...]`), so a failing request can be
  reported with its trace id straight from the error message.
- Upstream request rejections (4xx/5xx) log a structural message-skeleton
  summary (roles, content lengths, reasoning lengths, tool-call ids — never
  message text) to help locate malformed history shapes.
- `scripts/capture-proxy.mjs` and `scripts/replay-capture.mjs`: a local
  logging proxy (point `infiniai.baseUrl` at it to capture exact request
  bodies) and a standalone replayer with `--times` backend-coverage sampling
  and `--bisect` minimal-failing-subset reduction.

## [0.6.12] - 2026-09-21

### Fixed

- Kimi preserved-thinking conversations (`kimi-k3`, `kimi-k2.7-code`,
  `kimi-k2.7-code-highspeed`, `kimi-k2.6`) no longer fail with "Reasoning
  cannot be resumed for this conversation" when the replay cache has no entry
  for a prior assistant turn — for example after a cancelled or errored turn,
  replay-cache eviction or expiry, host-side history compaction, or switching
  storage scopes. Profiles that allow missing replay payloads
  (`allowsMissingReplayPayload`) now send those turns without
  `reasoning_content` instead of failing the request locally; reasoning that is
  still cached continues to be replayed. Verified against the InfiniAI gateway
  with 42/42 accepted live probes covering absent, empty-string, and mixed
  `reasoning_content` histories on plain and tool-call assistant turns in
  streaming and non-streaming modes (probe scenarios
  `kimi-k3-missing-reasoning-history-acceptance` and
  `kimi-mixed-reasoning-history-acceptance`).
- The InfiniAI output channel now logs a warning whenever a request proceeds
  with reasoning-replay gaps, so degraded replay is visible instead of silent.

## [0.6.11] - 2026-09-21

### Added

- Added dedicated reasoning-dialect profiles for `deepseek-v4.1-flash`,
  `deepseek-v4-flash-0731`, `deepseek-v4-pro-0813`, `glm-5.3`, and `glm-5.3-flash`,
  each matching the InfiniAI reasoning documentation, plus unit tests for every
  new profile.

### Fixed

- `glm-5.3` and `glm-5.3-flash` are now treated as forced-thinking: disabling
  thinking is no longer offered (the provider rejects `thinking.type: disabled`),
  and reasoning effort accepts `low`/`high`/`max` with a `max` default.
- `deepseek-v4.1-flash` now defaults to thinking on and is correctly toggleable
  (previously it defaulted off and could not enable thinking).
- `deepseek-v4-flash-0731` and `deepseek-v4-pro-0813` can now enable thinking via
  `thinking.type` (previously locked to a safe-off profile that could not enable).

## [0.6.10] - 2026-07-31

### Added

- Added **InfiniAI: Configure Agent Eligibility** to the Command Palette, Models-view toolbar, and model context menu.
  Each exact model ID can use **Automatic**, **Enable for Agent**, or **Disable for Agent** without editing JSON
  settings directly.
- Added effective capability provenance to Models-tree tooltips so users can distinguish live API metadata, extension
  metadata, user enable/disable overrides, and unknown capability.
- Added exact Agent-capability fallbacks for `deepseek-v3`, `glm-4.5-air`, `gpt-oss-120b`, `gpt-5.4`,
  `claude-haiku-4-5-20251001`, `gemini-3.1-flash-lite-preview`, `minimax-m2.7`, and `minimax-m3` after each passed a
  required tool call and a tool-result replay probe against InfiniAI Chat Completions.

### Changed

- All `claude-*` model IDs are now advertised as Agent-capable when InfiniAI's API omits tool-calling metadata, making
  the current Claude catalog selectable in Agent model pickers. This is an explicit family policy, not a claim that
  every InfiniAI Claude route passed the compatibility probes.
- Tool-calling model patterns now match case-insensitively. Guided exact-ID changes preserve unrelated wildcard rules,
  warn when a wildcard prevents the requested result, and rebuild cached metadata without refetching the model list.
- Updated the English and Simplified Chinese user guides, model-verification walkthrough, contributor guidance, and
  live catalog audit for the new Agent eligibility behavior.

### Fixed

- Prevented models whose InfiniAI catalog rows omit `toolCalling` from being excluded from Agent pickers when live API
  metadata, extension metadata, the Claude family policy, or a user override confirms eligibility.

### Known issues

- Agent eligibility metadata only makes a model selectable; it cannot repair an unavailable or misconfigured InfiniAI
  upstream route. A selected model can still fail when the route returns authentication, channel, server, or protocol
  errors.
- VS Code 1.130's Agents-window BYOK bridge does not render InfiniAI per-model configuration schemas. Values saved in
  normal **Manage Models** are still applied to requests, but configure reasoning, thinking, and output limits there
  before starting an Agents session.
- VS Code derives **Context Size** by adding advertised prompt and output budgets. Because `kimi-k3` publishes one
  shared 1,048,576-token window for both capacities, VS Code may display approximately **2M** even though the actual
  combined input and requested output limit remains **1M**.

## [0.6.9] - 2026-07-30

### Added

- Added a guided **InfiniAI: Add Provider Group** command and Getting Started walkthrough that explain VS Code's
  **Group Name** field before opening Language Models, including single-key defaults, multi-key naming, secret-safety
  guidance, and model-verification steps.

### Changed

- Clarified the API-key prompt so users know that VS Code stores the key securely and associates it with the provider
  group they just named.

### Fixed

- Advertised `kimi-k3` as image-input capable when InfiniAI's sparse model metadata identifies it only as a
  multimodal model, and preserved image-only user messages on OpenAI-compatible routes.

### Known issues

- VS Code 1.130 derives **Context Size** by adding a model provider's advertised prompt budget and maximum output
  limit. For `kimi-k3`, these capacities overlap within one shared 1,048,576-token context window, so VS Code may
  display approximately **2M**. The actual context remains **1M**, and input plus requested output must fit within
  that shared window. VS Code's context-usage and Agents/BYOK metadata may reflect the same inflated total.

## [0.6.8] - 2026-07-30

### Fixed

- Recognized exact `kimi-k3` as tool-call capable when catalog metadata is silent, allowing it in VS Code 1.130
  Agents while preserving explicit capability metadata and user-disable precedence.
- Recorded adaptive GLM-5.2 tool-call turns without `reasoning_content` as observed-empty, so a valid provider
  omission is no longer misclassified as lost replay state.
- Reset genuinely missing or conflicting GLM-5.2 preserved-thinking history with `clear_thinking: true`, avoiding
  partial reasoning reconstruction while retaining visible/tool history and the current-turn thinking and effort
  controls.
- Clarified that GLM-5.2's **Enabled** control is adaptive, and added diagnostics that distinguish replayed,
  observed-empty, missing/conflicting, and reset histories.

## [0.6.7] - 2026-07-29

### Fixed

- Fixed VS Code 1.130 provider resolution so the initial groupless lookup no longer invalidates configured InfiniAI
  credentials, cancels successful discovery, or starts a repeated `/maas/v1/models` request loop.
- InfiniAI models now settle in the model picker after one background discovery, including when a legacy keyless
  provider group remains beside a valid group. Configured model objects retain their exact credential without relying
  on a provider-group name that VS Code does not expose to extensions.

## [0.6.6] - 2026-07-29

### Added

- Added exact Kimi K2.x and K3 reasoning profiles for `kimi-k2-thinking`, `kimi-k2.5`, `kimi-k2.6`,
  `kimi-k2.7-code`, `kimi-k2.7-code-highspeed`, and `kimi-k3`. K2.5/K2.6 expose their verified thinking toggle,
  K2.7 Code and K3 enforce preserved thinking, and K3 exposes `Low`, `High`, and `Max` reasoning effort with a
  replay-safe `Max` automatic default.
- Added whole-history reasoning replay for Kimi K2.7 Code and K3, including ordinary assistant turns that do not
  contain tool calls, plus explicit local failures when required historical reasoning cannot be restored safely.
- Added VS Code 1.130 Agents-window eligibility for models with confirmed tool-calling support. New
  `infiniai.toolCallingModels` and `infiniai.disableToolCallingModels` settings allow explicit capability overrides,
  while unknown models remain ineligible by default.
- Added a configurable full-response model discovery timeout, `infiniai.modelDiscoveryTimeoutMs`, with a 15-second
  default that remains active through response-body download and parsing.
- Added provider-group status, retry timing, and model counts to the Models tree and `@infiniai /doctor`, together
  with direct **Manage Models**, **Retry Model Discovery**, and **Open Logs** actions.

### Changed

- InfiniAI credentials now come exclusively from VS Code model-provider groups. Models retain the exact group
  credential that resolved them, and multiple groups can use separate credentials without an extension-owned
  fallback key.
- Default model discovery and request routing now use the unified `/maas` endpoints. Explicit `modelDiscoveryUrl` and `modelRoutes[].baseUrl` overrides remain authoritative.
- Live model discovery now validates and deduplicates catalog rows, registers only chat-capable model types, applies provider-published context and output limits, and reports filtering diagnostics.
- Model discovery is now provider-owned and non-blocking: cached models return immediately, initial network work runs
  in the background, concurrent resolutions share one request, unchanged metadata does not trigger redundant VS Code
  refreshes, and last-good data remains available during transient failures.
- Discovery failures now use category-aware cooldowns and automatic background retries. Authentication failures wait
  for a credential change or explicit retry; rate limits honor `Retry-After`; network/server failures use bounded
  exponential backoff.
- Model configuration controls now use localized **Automatic** semantics and explain provider/profile defaults.
  Persisted output-token values above a model's current advertised maximum are ignored instead of being sent upstream.
- DeepSeek V4 reasoning replay and effort controls now apply only to the verified `deepseek-v4-pro` and
  `deepseek-v4-flash` IDs. Other V4 variants use a conservative safe-off profile until independently verified.
- Provider capability handling is conservative and evidence-based: explicit catalog values are authoritative, known
  probed DeepSeek V4/MiMo models receive tool-calling fallbacks only when metadata is silent, and explicit
  `vision: false` prevents image-capability name heuristics from overriding the provider.
- Configuration changes now invalidate only the affected layer: discovery endpoint/timeout changes restart discovery,
  routing/capability changes rebuild cached metadata locally, visibility changes only refresh the provider list, and
  request-only settings no longer refetch models.
- The Marketplace minimum is now VS Code `^1.130.0`; development typings remain aligned to stable API version `1.125.0`.

### Fixed

- Prevented **Fetch available models** from blocking VS Code's shared language-model provider sequence when InfiniAI
  discovery is slow, stalled after response headers, or unavailable.
- Fixed provider-group lifecycle handling so deleted or updated groups cannot leave requestable models bound to stale
  credentials. Groups sharing one key now retain isolated model bindings while safely sharing discovery cache state.
- Classified InfiniAI's live `503 Wrong Bearer Token` response and localized `401` invalid-key response as
  authentication failures, while keeping model-specific access errors from automatically invalidating every group.
- Explicit model refresh is now cancellable, aborts superseded discovery, and surfaces direct Manage Models/log
  remedies instead of leaving the Models window in an unrecoverable progress state.
- Kimi and other tool requests now enforce each verified profile's required-tool-choice shape and reject unsupported
  combinations locally instead of sending speculative payloads.

### Removed

- Removed the public plan picker, plan tree node, dual-account UI, `infiniai.plan` and `infiniai.coding.*` settings, and the contributed `infiniai.switchPlan` command.
- Removed the extension-managed authentication provider, `infiniai.setApikey` and `infiniai.signOut` commands,
  standalone fallback credential storage, and related compatibility paths.
- Removed the obsolete prompt to install the standalone `github.copilot-chat` extension; VS Code 1.130's built-in
  stable Chat and language-model provider surfaces are sufficient.

## [0.6.5] - 2026-06-17

### Added

- GLM-5.2 now has a dedicated OpenAI-compatible reasoning profile with model-picker `Reasoning effort` choices limited to `Unset`, `High`, and `Max`, default replay effort `max`, and built-in 1,000,000-token context metadata.

## [0.6.4] - 2026-06-03

### Fixed

- DeepSeek V4 OpenAI-compatible reasoning replay now treats compaction-generated tool-call turns without historical `reasoning_content` as best-effort instead of failing locally. Live probes confirmed `deepseek-v4-pro` and `deepseek-v4-flash` accept follow-up requests with the assistant tool call and tool result preserved while `reasoning_content` is omitted.
- Kimi K2 OpenAI-compatible reasoning replay now treats tool-call turns without historical `reasoning_content` as best-effort instead of failing locally. Live probes confirmed `kimi-k2.6` accepts follow-up requests with captured, omitted, and blank historical `reasoning_content` in non-streaming and streaming modes.

## [0.6.3] - 2026-06-02

### Added

- Confirmed Claude adaptive-thinking models on Anthropic Messages routes (`claude-opus-4-6`, `claude-opus-4-7`, and `claude-sonnet-4-6`) now expose thinking controls in the model picker and send the provider-native `thinking: { type: "adaptive", display: "summarized" }` request shape when thinking is enabled.
- `claude-sonnet-4-5-20250929` now uses the non-adaptive Anthropic extended-thinking request shape, sending `thinking: { type: "enabled", budget_tokens: ... }` when thinking is enabled.
- Anthropic thinking replay now captures and replays `redacted_thinking` blocks, so Claude tool-call conversations can preserve provider-required thinking continuity even when the provider redacts the visible thinking text.

### Fixed

- Anthropic Messages requests now send Bearer authorization in addition to Anthropic-compatible headers, matching InfiniAI endpoints that require `Authorization: Bearer ...`.
- Explicitly setting `Thinking mode` to `Disabled` no longer requires thinking replay preflight, so users can use disabled thinking as the intended escape hatch for conversations without preserved thinking context.
- Anthropic streaming usage tracking now reads usage from both `message_start.message.usage` and delta usage payloads.
- Claude adaptive-thinking tool-call turns that emit no `thinking` or `redacted_thinking` block are now recorded as observed no-payload turns, preventing false missing-replay failures on the next request.

## [0.6.2] - 2026-06-01

### Changed

- OpenAI-compatible DeepSeek V4 model picker reasoning effort is now limited to `Unset`, `High`, and `Max`; unsupported `low` and `medium` values are ignored for that profile.

## [0.6.1] - 2026-05-30

### Fixed

- VS Code model metadata now advertises practical prompt budgets instead of reserving each provider's full maximum completion window. This delays unnecessary Copilot Chat compaction for long-context models such as GLM 5.x, Kimi K2.6, DeepSeek V4, and MiMo while keeping a 16K interactive output reserve.

## [0.6.0] - 2026-05-29

### Fixed

- GLM thinking replay is now best-effort for compaction-generated tool-call turns that contain no reasoning text: captured `reasoning_content` is still replayed when available, but provider-accepted continuations are no longer blocked locally only because compaction produced a no-reasoning tool call.
- OpenAI-compatible streaming replay capture now also recognizes choice-level `reasoning_content` before tool calls.

## [0.5.9] - 2026-05-29

### Changed

- MiMo V2 defaults now prefer OpenAI-compatible Chat Completions, confirmed MiMo V2 model IDs expose reasoning effort and replay controls, and unprobed MiMo V2 variants remain safe-off.
- DeepSeek thinking replay is now transport-aware: `deepseek-r1` uses forced OpenAI `reasoning_content` replay, Anthropic `deepseek-v3.2` exposes Anthropic `thinking` plus `output_config.effort`, and forced `deepseek-v3.2-thinking` is included in the replay defaults without broadening the base `deepseek-v3.2` model.
- `infiniai.enableThinkingRoundTripForModels` now adds exact defaults for `deepseek-r1` and `deepseek-v3.2-thinking`, while leaving `deepseek-v3.2`, `deepseek-r1-distill-qwen-32b`, and `pro-deepseek-r1` out until separately verified.
- GLM built-in route defaults now align with OpenClaw's bundled Z.AI provider: GLM 4.5+, 4.6, 4.7, and 5.x models default to OpenAI-compatible Chat Completions instead of Anthropic Messages.
- Kimi K2 defaults now prefer OpenAI-compatible Chat Completions even when catalog metadata is Anthropic Messages, so preserved thinking uses the known `thinking.keep` plus `reasoning_content` shape by default.
- DeepSeek V4 defaults now prefer OpenAI-compatible Chat Completions even when catalog metadata is Anthropic Messages, avoiding the Anthropic thinking-plus-tools stream shape unless the user explicitly routes the model back.
- Manually routed Kimi Anthropic Messages requests now use a conservative safe-off profile: thinking defaults to `disabled`, no reasoning effort is exposed, and the model-id round-trip default is not applied to that transport.
- Anthropic-routed DeepSeek V4 requests now use a conservative safe-off profile: thinking defaults to `disabled`, no reasoning effort is exposed, and the `deepseek-v4*` round-trip default applies only to the OpenAI-compatible route.

### Fixed

- GLM thinking replay preservation now applies the provider-native `thinking.clear_thinking: false` control during round-trip requests and reports replay-miss context with model, transport, profile, carrier, and affected tool call IDs.
- Kimi tool schemas are sanitized before OpenAI-compatible and Anthropic Messages requests to avoid Moonshot-incompatible schema shapes such as nullable enums, tuple `items`, `$ref` siblings, and missing scalar `type` fields.
- DeepSeek V4 on the Anthropic Messages route no longer sends `thinking: enabled` by default on tool-call turns, avoiding provider streams that put `input_json_delta` on a `thinking` block instead of a valid `tool_use` block.
- Malformed Anthropic streams that send `input_json_delta` without an active `tool_use` block now fail with a clear protocol error instead of silently dropping tool arguments.

## [0.5.8] - 2026-05-19

### Fixed

- InfiniAI model hover text now includes the configurable model controls directly, so `Reasoning effort` and `Thinking mode` are visible before VS Code refreshes its own gated configuration-tag display.

## [0.5.7] - 2026-05-19

### Added

- Family-specific reasoning replay profiles for OpenAI-compatible GLM, Kimi, Qwen, MiMo V2, DeepSeek V4, MiniMax, and Anthropic Messages routes. Replay now follows the resolved model profile instead of assuming every family uses the same `reasoning_content` shape.
- Carrier-aware replay for MiniMax split mode: streamed `reasoning_details` are stored and replayed as `assistant.reasoning_details` instead of being collapsed into `reasoning_content`.
- Family-specific preservation controls for replayed thinking context: GLM uses `thinking.clear_thinking`, Kimi uses `thinking.keep`, and Qwen uses `preserve_thinking`.

### Changed

- MiniMax requests now always include `reasoning_split: true` so split-mode reasoning is requested consistently on OpenAI-compatible and Anthropic-routed paths.
- `infiniai.enableThinkingRoundTripForModels` now ships with verified replay-capable family defaults: `mimo-v2*`, `deepseek-v4*`, `glm-5*`, `glm-4.7*`, `kimi-k2*`, and `minimax*`. User patterns extend that list.
- README files now document the profile-based replay design, MiniMax `reasoning_split`, provider-native replay carriers, and the narrower model picker thinking controls.

## [0.5.6] - 2026-05-16

### Changed

- Thinking replay now works for Anthropic-routed MiMo/DeepSeek tool-call conversations, not only OpenAI-compatible routes. Anthropic streaming captures `thinking` blocks and optional signatures, then replays them before prior `tool_use` blocks when an opted-in model needs the previous reasoning context.
- README files now document the user flow for opting thinking models into replay and clarify that replay safety follows Claude-compatible models across OpenAI Chat Completions and Anthropic Messages protocol switching.

### Fixed

- Opted-in Claude-compatible thinking models such as `mimo-v2.5-pro` no longer bypass replay safety when routed through Anthropic Messages, avoiding the `reasoning_content` HTTP 400 seen after tool-call turns.

## [0.5.5] - 2026-05-16

### Added

- Stable-safe model picker controls for max output tokens, reasoning effort, and thinking mode. Unset/Empty values send no optional reasoning or thinking parameters; selected reasoning effort is sent on OpenAI-compatible routes only.
- `InfiniAI: Switch Model Protocol` command and InfiniAI Models tree context action for Claude-compatible models. The UI writes exact per-model `infiniai.modelRoutes` overrides for OpenAI Chat Completions or Anthropic Messages, and can reset the exact override.
- Generated built-in InfiniAI catalog metadata for richer model families, context windows, route defaults, chat/non-chat filtering, and capability hints.

### Changed

- The Models tree tooltip now shows effective transport, route source, endpoint kind, picker visibility, and core capabilities.
- `@infiniai /models` includes the route source column, and `@infiniai /doctor` reports total configured route overrides plus exact per-model route overrides.
- `@infiniai /test` now chooses only from visible InfiniAI models in the provider cache and no longer requires tool-calling capability for a simple health request.
- The README files now document the stable-gray API policy used for `isUserSelectable`, `configurationSchema`, and model configuration request options while keeping the Marketplace manifest free of proposed API declarations.
- Detailed proposed-API compatibility guidance for thinking replay now lives in `reports/infiniai-thinking-replay-store-design-report.md`, keeping the README files focused on user-facing behavior.

### Fixed

- The Local Usage dashboard reset action now uses a native VS Code confirmation dialog and reliably clears locally recorded usage data after confirmation.
- Protocol switching deduplicates exact per-model route entries, places exact overrides before broader wildcard matches, and drops stale `baseUrl` values when changing transport through the UI.

## [0.5.4] - 2026-05-15

### Added

- Extension-owned `reasoning_content` replay for explicitly opted-in thinking models. Configure `infiniai.enableThinkingRoundTripForModels` with model ID patterns such as `mimo-v2*` or `deepseek-v4*` to let the extension capture and replay structured reasoning for tool-call conversations.
- `infiniai.thinkingReplayStore` for replay storage selection:
  - `"localPlaintext"` is the default and stores replay data in a local plaintext extension-storage file so opted-in thinking tool-call conversations can continue after VS Code reload or restart while cache entries remain valid.
  - `"memory"` keeps replay data process-local and writes no replay cache file, but cannot resume thinking tool-call conversations after VS Code reload or restart.
- `InfiniAI: Clear Thinking Replay Cache` command for removing the active replay cache.

### Changed

- `infiniai.disableThinkingForModels` is now additive: built-in safety defaults for known MiMo V2 and DeepSeek V4 thinking models always remain active, while user patterns extend the list.
- `infiniai.enableThinkingRoundTripForModels` is now documented and implemented as an experimental, best-effort, heuristic opt-in layered on top of `infiniai.disableThinkingForModels`. If a model matches both settings, the opt-in keeps thinking enabled only when replay preflight proves the required `reasoning_content` is available; otherwise the extension fails locally instead of sending a request that would trigger HTTP 400.
- Removed `enabledApiProposals` from the Marketplace manifest. The optional `LanguageModelThinkingPart` runtime detector remains only for development/custom-host compatibility; replay correctness and HTTP 400 mitigation no longer depend on proposed APIs.

### Fixed

- Opted-in MiMo V2 and DeepSeek V4 tool-call conversations now replay required `reasoning_content` before the next OpenAI-compatible request. If replay data is missing, expired, conflicting, or unavailable, the extension fails locally instead of sending an unsafe request that would trigger upstream HTTP 400.
- Affected models still force-disable thinking by default when not explicitly opted in, preserving the safe out-of-the-box behavior on VS Code Stable and Insiders.

## [0.5.3] - 2026-05-13

### Fixed

- `/test` now probes the first visible chat-capable InfiniAI model instead of the first raw discovered model. This avoids sending chat-completions probes to image/video generation models such as `stable-diffusion-1.5`, which can return HTTP 500 from the upstream API.

## [0.5.2] - 2026-05-13

### Added

- Provider-level model visibility controls. The InfiniAI Models view now lets users hide or show individual InfiniAI models. Hidden models are filtered out before the extension reports models to VS Code, while remaining visible in the InfiniAI Models view for later re-enabling.
- `infiniai.hiddenModelPatterns` setting with default provider-level filters for image / video generation model families: `*vidu*`, `*seedream*`, `*seedance*`, `*image*`, `*diffusion*`, `*hailuo*`, and `*kling*`. `infiniai.hiddenModels` stores exact hidden model IDs, and `infiniai.visibleModels` stores exact IDs that should override the hidden pattern list.

### Fixed

- InfiniAI models now report `isUserSelectable: true` in `provideLanguageModelChatInformation`, ensuring they are included in VS Code's chat model picker by default on hosts that honor this proposed metadata field.

### Known upstream behavior (VS Code Insiders)

- VS Code **Insiders 1.120.0** (`0958016b2af9f09bb4257e0df4a95e2f90590f9f`) no longer shows the eye / eye-closed model visibility controls in the Manage Models editor. This is an upstream VS Code change from microsoft/vscode#314598 ("Remove visibility controls for models in the model configuration window"), not an InfiniAI extension regression.
- **Mitigation in 0.5.2**: setting `isUserSelectable: true` keeps eligible InfiniAI models visible in the model picker by default, while the provider-level visibility controls above replace the removed VS Code per-model show / hide UI for InfiniAI models.

## [0.5.1] - 2026-05-13

### Added

- `infiniai.disableThinkingForModels` setting (string-array glob, supports `*` wildcards). Defaults to `mimo-v2-pro`, `mimo-v2.5-pro`, `mimo-v2.5`, `mimo-v2-omni`, `mimo-v2-flash`, `deepseek-v4*` (#17).
- README "Thinking mode" section (English + Chinese) explaining the upstream `reasoning_content` echo-back requirement, why the stable VS Code language-model API cannot satisfy it, the trade-off, and how to override (#17).
- Manifest now declares `enabledApiProposals: ["languageModelThinkingPart"]`. The extension performs a runtime capability check (`src/proposedApi.ts`) and, when the host actually exposes `vscode.LanguageModelThinkingPart` (VS Code Insiders launched with `--enable-proposed-api drewzhao.infiniai-copilot`), automatically: (1) streams reasoning chunks as `LanguageModelThinkingPart` parts so the chat UI preserves them across turns, (2) echoes `reasoning_content` back to MiMo V2 / DeepSeek V4 on subsequent turns to avoid the HTTP 400, and (3) skips the force-disable injection. Stable VS Code transparently falls back to the previous force-disable behavior. README + Chinese README updated with Insiders opt-in instructions.

### Fixed

- HTTP 400 `reasoning_content is required when the previous assistant message contains tool calls` against known Xiaomi MiMo V2 model IDs and the DeepSeek V4 family on the second turn of a tool-call loop. The OpenAI-compatible request body now injects both `enable_thinking: false` and `thinking: { type: "disabled" }` for matching models (#17).

## [0.5.0] - 2026-05-12

### Added

- `withProgress` notification while the provider fetches and caches models on cache-miss, so users see feedback during the first chat after activation (#3).
- Localized manifest (`package.nls.json`, `package.nls.zh-cn.json`) and runtime strings via `vscode.l10n` with a `l10n/` bundle directory; English fallback + Simplified Chinese translation included (#5).
- `InfiniAIAuthenticationProvider` registered with `vscode.authentication`, surfacing Standard and Coding plan API keys in the Accounts menu, with sign-in / sign-out wired through a shared persistence path (#6).
- New `InfiniAI` activity bar container with a Models tree view (`infiniai.modelsView`) showing discovered models, route metadata, and a refresh action (#8a).
- Local Usage dashboard webview (`infiniai.usageView`) inside the activity bar that visualizes recent chat usage events and supports exporting the data (#9a).
- Actionable error toasts: chat-response failures are classified (auth / quota / rate-limit / network / model-not-found / server) and surfaced via `vscode.window.showErrorMessage` with one-click recovery buttons — Set/Get API Key, Open Dashboard, Switch Plan, Refresh Models, Open Settings (#11).
- `src/ui/quickPick.ts` with reusable `pickPlan()` and `pickAccountToSignOut()` helpers built on `window.createQuickPick` (separators, gear buttons, current-plan check icon, focus-out persistence) (#12).
- Copilot Chat dependency check: a one-time `showInformationMessage` prompts to install `github.copilot-chat` when missing, with a 7-day snooze persisted in `globalState` and re-evaluation on `vscode.extensions.onDidChange` (#14).
- LanguageStatusItem (`infiniai.model`) showing the most recently used model and `used / max tokens (transport)`; severity escalates to Warning at ≥90% context-window utilization (#15).
- Declared `extensionKind: ["ui", "workspace"]`, `capabilities.virtualWorkspaces`, and untrusted-workspace support so the extension can surface in remote / virtual / web hosts (#16).

### Changed

- `extension.ts` plan / sign-out flows route through the new QuickPick helpers instead of inline `showQuickPick` calls (#12).
- `copilotChatDependency` branches on `vscode.env.uiKind`: on `UIKind.Web` the install action opens the Marketplace listing via `env.openExternal` instead of invoking the desktop-only `workbench.extensions.installExtension` command (#16).
- The chat-response catch path now additionally surfaces a categorized toast while still re-throwing so VS Code's inline chat error rendering is preserved (#11).

## [0.4.0] - 2026-04-27

### Added

- Added stable `@infiniai` chat participant commands: `/doctor`, `/models`, `/models refresh`, and `/test`.
- Added provider-owned model discovery cache with TTL, in-flight request dedupe, route metadata, last-good fallback, and invalidation on configuration or secret changes.
- Added configurable `infiniai.modelDiscoveryUrl`, `infiniai.modelCacheTtlMs`, and `infiniai.modelRoutes`.
- Added metadata-driven OpenAI, Anthropic, and Vertex route resolution.
- Added a shared cancellation-aware SSE reader that handles split chunks, CRLF, multiline `data:` events, `[DONE]`, and final buffer flushing.
- Added typed provider errors and redacted `LogOutputChannel` logging.

### Changed

- Raised the VS Code engine target to `^1.117.0`.
- Removed the hard dependency on the standalone `github.copilot-chat` extension.
- Switched to npm-only dependency management and removed the pnpm lockfile.
- Kept activation lazy by relying on stable provider and participant contribution activation.
- Routed Anthropic requests to `/v1/messages` and Vertex requests to `:streamGenerateContent` when route metadata selects those transports.
- Made retry, delay, streaming, model discovery, and health checks cancellation-aware.

### Fixed

- Fixed retry configuration to read `infiniai.retry`.
- Fixed language model provider disposal by registering provider resources in `context.subscriptions`.
- Fixed status bar command wiring to invoke `infiniai.setApikey`.
- Removed proposed API `.d.ts` remnants and proposed API launch flags.
- Prevented malformed streaming JSON and provider protocol errors from being silently swallowed.

### Tests

- Added coverage for retry attempt semantics, route resolution, and SSE final-buffer/multiline parsing.
- Verified compile, lint, unit tests, and VSIX build for the modernization release.

## [0.2.1] - 2026-03-09

### Changed

- Migrated from proposed VS Code APIs to stable marketplace APIs.
- Removed `enabledApiProposals` from `package.json` (was `["chatProvider", "languageModelThinkingPart"]`).
- Removed `LanguageModelThinkingPart` usage; thinking content is now tracked internally without emitting response parts.
- Simplified thinking buffer management by removing flush timers and delayed reporting.

### Fixed

- Updated type definitions to use stable `vscode.LanguageModelResponsePart` instead of proposed `LanguageModelResponsePart2`.

## [0.2.0] - 2026-02-13

### Added

- Smarter image input capability detection using model metadata (e.g. `vision`, `architecture.input_modalities`) with a heuristic fallback.
- User overrides for image input capability:
  - `infiniai.imageInputModels` to force-enable image input by model ID pattern (supports `*` wildcard).
  - `infiniai.disableImageInputModels` to force-disable image input by model ID pattern (supports `*` wildcard).
- First-time plan selection prompt when the extension needs to ask for an API key interactively (Standard vs Coding), with the choice persisted to `infiniai.plan`.
- Mocha unit tests for plan selection and image capability resolution (`npm test`).

### Changed

- `infiniai.plan` no longer declares a manifest default; the extension treats unset as `standard` for routing and prompts for plan selection during interactive API key entry.
- `npm test` now runs `tsc` + Mocha unit tests (instead of `vscode-test`).
