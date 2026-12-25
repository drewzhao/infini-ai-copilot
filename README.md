# GenStudio Provider for Copilot

[简体中文](README.zh.md) · [What’s new in 0.7.8](CHANGELOG.md)

Use your GenStudio API key to chat with a model in VS Code or ask an Agent to work with your project files.
For [supported models](#thinking-mode), the extension can restore reasoning from replies and tool calls when
you reopen the same chat after restarting VS Code. No system environment variables are required.

**New in 0.7.8** · Copilot and Local can use the token counts returned by GenStudio.
For `qwen4-max` on GenStudio Cloud with Chat Completions, diagnostics now flag requests
near the input limit and explain how to continue if the conversation is too long.

See [upgrade instructions](#upgrade-from-an-older-version) for existing installations.

## Documentation

- [Quick start](#quick-start)
- [Provider groups and Group Name](#provider-groups-and-group-name)
- [API key management](#api-key-management)
- [Add a deployment or account](#add-a-deployment-or-account)
- [Configuration](#configuration)
- [Model controls and Agents](#model-picker-controls)
- [Routing and protocol switching](#routing-and-protocol-switching)
- [Thinking and replay](#thinking-mode)
- [Common procedures](#common-procedures)
- [Investigate an interrupted reply](#investigate-an-interrupted-reply)
- [Manage local reasoning history](#manage-local-reasoning-history)
- [Review or remove local usage records](#review-or-remove-local-usage-records)
- [Command reference](#command-reference)
- [Troubleshooting](#troubleshooting)

## Quick start

1. Install **GenStudio Provider for Copilot** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=drewzhao.infiniai-copilot). If you have the VSIX file, run **Extensions: Install from VSIX...** and select it.
2. Open the Command Palette (`Cmd+Shift+P` on macOS or `Ctrl+Shift+P` on Windows/Linux) and run **GenStudio: Add Provider Group**. Read the Group Name guide, then select **Open Language Models**.
3. In the Language Models window, select **Add Models**, then **GenStudio**.
4. Accept the default **Group Name** `GenStudio` when using one API key, or enter a descriptive name such as `Work` or `Personal` when using multiple keys. Then enter your GenStudio API key.
5. In **Chat**, select **New Chat** (`+`). Under **Session Target**, we recommend **Copilot**. We tested reasoning replay after a restart and after automatic context compaction with the Copilot harness.
6. Select a GenStudio model in the model picker and send a message. For example, ask it to explain a function in the current file.

Keep the default protocol and reasoning settings for the [models with built-in replay settings](#thinking-mode).
If the list is empty, [check the provider group and refresh the models](#no-models-appear).

For a second gateway, [add a deployment](#add-a-deployment-or-account) so it uses its own key.
The extension shows cached models while refreshing the list in the background. To retry, run **GenStudio: Refresh Models**.

### Provider groups and "Group Name"

After you select **Add Models** > **GenStudio**, VS Code asks for a **Group Name** before it asks for the API key.
The name identifies a GenStudio provider group in VS Code. It stays local and has no effect on requests or API-key validity.

VS Code owns that popup and does not let providers customize its title, placeholder, or helper text. Use **GenStudio:
Add Provider Group** for an explanation immediately before opening the Language Models window. You can revisit the same
guidance through **Help: Get Started** > **Get Started with GenStudio**.

Provider groups provide three benefits:

- Multiple GenStudio accounts or API keys can coexist in one VS Code installation. Models discovered with a key remain
  bound to that key's group.
- **Update API Key**, **Rename Group**, **Delete**, model visibility, and per-model settings can target the intended
  configured instance.
- The normal VS Code model picker can present groups separately when the same GenStudio model ID is available through
  more than one credential.

Choose a group name as follows:

1. For one GenStudio API key, keep the prefilled name `GenStudio`.
2. For multiple keys, use a short purpose-based name such as `Work`, `Personal`, or `Team A`. Names must be unique among
   GenStudio groups.
3. Do not put an API key or other secret in the name. Group names are visible in VS Code's UI and non-secret
   configuration.
4. Rename the group later through **Rename Group** if its purpose changes. Renaming changes the local label, not the API
   key or upstream GenStudio account.

Each VS Code group has its own API key. All groups added through **Language Models** share the default
gateway and protocol settings. In VS Code 1.130, the Agents window can confuse groups with the same model ID.
Use one group per model on that version.

### API key management

For groups on the default gateway, manage keys in VS Code's **Language Models** window.

| Goal                                    | Procedure                                                                                                                                                                                                                     |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add an API key                          | Run **GenStudio: Add Provider Group**, read the guide, select **Open Language Models**, then choose **Add Models** > **GenStudio**. Accept or edit the [Group Name](#provider-groups-and-group-name), then enter the API key. |
| Replace an API key                      | Open the action menu for the GenStudio provider group and select **Update API Key**.                                                                                                                                          |
| Rename a provider group                 | Open the provider-group action menu and select **Rename Group**.                                                                                                                                                              |
| View the non-secret group configuration | Select **Open in Language Models (JSON)**. The API key remains secret and is not managed in that JSON file.                                                                                                                   |
| Remove an API key and group             | Select **Delete** from the provider-group action menu and confirm. VS Code removes the group and its stored secret.                                                                                                           |
| Fully reset a key                       | Delete the provider group, then use **Add Models** > **GenStudio** to create it again.                                                                                                                                        |

### Add a deployment or account

Use a separate profile to keep a private gateway alongside GenStudio Cloud or to give a second account its own
protocol choices. For example, you can use the same model on both gateways and change its protocol on just one.

1. Run **GenStudio: Manage Deployments and Accounts** and choose **Add a deployment or account**.
2. Enter a unique name and the trusted HTTPS gateway root, such as `https://gateway.example.com/maas`.
   Leave off operation paths such as `/v1/messages`.
3. Confirm the displayed gateway before entering its API key. Select the model labeled with that deployment in Chat.

The extension saves the profile and its key in VS Code SecretStorage. It uses one key for model discovery and
all protocols within that profile. It never uses another profile's key as a fallback. Reopen the command and
select the deployment, then choose **Replace API Key** or **Remove deployment**. To change its address, add a new profile.

### Where to find GenStudio

- The **GenStudio** activity bar contains a **Models** tree for provider-group status, model refresh, provider filtering,
  guided provider-group setup, direct access to VS Code Manage Models, per-model Agent eligibility, and protocol
  switching.
- Its **Usage** view contains the **Local Usage** dashboard, records streamed request usage locally, and provides
  **Export CSV** and **Reset** actions. Resetting records requires confirmation.
- Open **Actions** in **Models** to [check the setup and test a connection](#refresh-model-discovery-and-test-connectivity).
  You can also run these commands from the Command Palette.
- **Help: Get Started** > **Get Started with GenStudio** reopens the provider-group and model-verification walkthrough.

## Requirements

- VS Code 1.130 or later (1.x)
- A valid GenStudio API key from [the GenStudio console](https://cloud.infini-ai.com)

The extension uses VS Code's built-in Chat and language model provider APIs. No standalone Copilot Chat extension is required.

## Development

To build the extension from source, use Node.js 24 and npm.

```bash
npm ci
npm run lint
npx prettier --check .
npm run compile
npm test
npm run test:replay
npm run catalog:check
npm run build
```

Run `npm run catalog:sync` after changing the public profiles in `config/model-profiles.json` or the bundled metadata in `reports/genstudio-model-metadata.generated.json`. Run `npm run catalog:check` to check the generated TypeScript without writing files. Both commands run offline using only this checkout.

To run the extension locally:

1. Open this repository in VS Code `1.130+`.
2. Press `F5` to launch the Extension Development Host.
3. In the development host, use the model picker to add GenStudio models or run **GenStudio: Show Diagnostics**.

## Activation And Logging

VS Code activates the extension when you use its language model provider, open a GenStudio view or run a GenStudio command.

Logs are written to a VS Code `LogOutputChannel` named `GenStudio`. The extension redacts secrets, prompts, tool results, image data, auth headers, and full response bodies.

Useful log fields include request id, model id, provider transport, endpoint host/path, HTTP status, retry attempt, elapsed time, streamed bytes, and finish reason.

## Configuration

For GenStudio Cloud, leave `genstudio.gatewayUrl` empty. The extension connects to `https://cloud.infini-ai.com/maas` by default.

To use one custom gateway for all GenStudio groups added through **Language Models**, check that each group's
key belongs to that gateway. Add the following setting to your VS Code user `settings.json`, replacing the
example URL with your gateway root. A trailing `/v1` is optional.

```json
{
  "genstudio.gatewayUrl": "https://gateway.example.com/maas"
}
```

The extension builds the model list and protocol URLs from this root. Setting it overrides the
[legacy URLs](#legacy-settings) and any `baseUrl` in `genstudio.modelRoutes` while preserving the protocol
selection rules. To use multiple gateways, [add a deployment](#add-a-deployment-or-account).

- Gateway URLs and routes in workspace settings are ignored. To retain an older project configuration, review
  those values before moving trusted addresses and rules to **User Settings**.
- `genstudio.modelDiscoveryTimeoutMs`: Full model-discovery timeout, including response-body download and parsing. Defaults to 15 seconds.
- `genstudio.modelCacheTtlMs`: Model discovery cache TTL in milliseconds. Set `0` to refresh every request.
- `genstudio.claudePromptCacheTtl` requests a prompt cache lifetime of `"5m"` (default) or `"1h"` for Claude
  over Anthropic Messages only. It leaves model discovery and local reasoning replay unchanged.
  You can [check cache writes and reads](#review-or-remove-local-usage-records) in diagnostics.
- `genstudio.modelRoutes` sets protocol preferences for the default groups. The first matching `pattern`
  selects the `transport`. See [Routing and protocol switching](#routing-and-protocol-switching).
- `genstudio.imageInputModels`: Force-enable image input for matching model IDs. Supports `*` wildcards.
- `genstudio.disableImageInputModels`: Force-disable image input for matching model IDs. Supports `*` wildcards.
- `genstudio.toolCallingModels` enables tool calling and Agent selection for matching models. Use
  **GenStudio: Configure Agent Eligibility** for individual IDs. Edit this setting directly for `*` wildcard patterns.
- `genstudio.disableToolCallingModels`: Force-disable tool calling and Agent eligibility. This list wins over `genstudio.toolCallingModels`. Models with no live, catalog, or user confirmation default to no tool calling instead of being advertised optimistically.
- `genstudio.disableThinkingForModels` turns off thinking where the model and protocol allow it.
  Your entries take priority over both built-in and custom replay rules. See [Thinking mode](#thinking-mode).
- `genstudio.enableThinkingRoundTripForModels` adds models to the built-in replay list. The extension must
  support reasoning replay for the model and protocol. Both settings default to `[]` and accept case-insensitive
  `*` patterns. Leave them empty to use the built-in rules. The built-in replay list includes
  `kimi-k2-thinking`, `kimi-k2.5`, `kimi-k2.6`, `kimi-k2.7-code`, `kimi-k2.7-code-highspeed`, `kimi-k3`,
  `kimi-k3.1-pro`, `deepseek-v4-pro`, `deepseek-v4-flash`, `deepseek-v4.1-flash-1214`, `deepseek-r1`,
  `deepseek-v3.2-thinking`, `mimo-v2*`, `glm-5*`, `glm-4.7*`, and `minimax*`.
  On GenStudio Cloud, the Claude and Qwen4 Max models in the replay table below work without extra patterns.
- `genstudio.thinkingReplayStore` controls local reasoning history. The default `"localEncrypted"` encrypts each record in `thinking-replay-v3.jsonl` with AES-256-GCM using a key derived from a secret in VS Code SecretStorage. If key storage is unavailable, the extension uses memory only. Each cache retains up to 2,000 entries or 16 MB for up to seven days. On upgrade, the extension removes old unencrypted caches in the active storage directory. Previous `"localPlaintext"` settings use encrypted storage.
- `genstudio.retry` controls [automatic retries](#handle-a-rate-limit) for chat requests.

Model visibility has two independent layers:

1. The GenStudio provider filter (`genstudio.hiddenModels`, `genstudio.hiddenModelPatterns`, and
   `genstudio.visibleModels`) controls which discovered models the extension returns to VS Code. The Models tree edits
   this layer.
2. **VS Code Manage Models** controls whether a returned model is shown in VS Code pickers. Use
   **GenStudio: Open VS Code Manage Models** for this layer.

An extension-filtered model cannot appear in Manage Models because VS Code never receives it. Conversely, a model
hidden in Manage Models can still appear as included in the GenStudio Models tree.

### Legacy settings

The Settings editor shows these settings only when configured. If you need separate URLs, keep
`genstudio.gatewayUrl` empty and edit the following entries in your user `settings.json`.

- `genstudio.baseUrl` supplies the base for Chat Completions and Responses, usually ending in `/v1`. Private Gemini endpoints also use this base unless overridden.
- `genstudio.anthropic.baseUrl` supplies the Messages base. The extension appends `/v1/messages`.
- `genstudio.modelDiscoveryUrl` specifies the full URL for the model list. When empty, the extension appends
  `/models` to the Chat Completions base.

`genstudio.delay` sets the minimum time in milliseconds between the end of one chat request and the start
of the next. Keep the default of `0` unless the service requires a gap. Adding a delay can slow down consecutive tool calls.

## Model Picker Controls

The extension exposes stable-safe model configuration through VS Code:

- **Max output tokens** in **Manage Models** limits the length of a reply. For most Chat Completions
  models, **Automatic** uses the output budget shown in VS Code. A smaller limit set by you or Copilot
  takes precedence. Other protocols use their own model limits.
- For `qwen4-max` on GenStudio Cloud with Chat Completions, VS Code gets a window of up to
  1,000,000 tokens, normally split into 967,232 for input and 32,768 for output. In Copilot chat,
  **Automatic** allows up to 64K for a text reply when space permits. Choose 32K to keep the earlier cap.
  With thinking on, up to 256K is available for reasoning and the answer combined. Turning thinking off
  limits output to 128K. Longer replies can take more time and cost more.
  The service accepts up to 983,616 input tokens with thinking on and 991,808 with it off.
  Near these limits the extension can reduce the output budget on a matching continuation.
  If the input is too long, shorten it, attach fewer files, or run `/compact`. If the summary also
  exceeds the limit, start a new chat.
- **Input and output budgets** share one context window. By default the extension reserves up to a quarter
  of the window for output, capped at 32,768 tokens (65,536 for native Gemini 4). A lower model limit
  takes precedence. Outside native Gemini, a missing output limit defaults to 4,096. The rest is available for input.
  For example, a 128,000-token window with a 64,000-token output limit gives VS Code 96,000 input and
  32,000 output tokens. These figures describe the picker budget. The request limit depends on the protocol
  and your **Max output tokens** setting.
- **Reasoning effort** appears in **Manage Models** and, for the selected model, in VS Code's inline **Thinking
  Effort** control. With Chat Completions, `kimi-k3.1-pro` offers `Low`, `High`, and `Max`.
  `deepseek-v4.1-flash-1214` also offers `Medium`. For both models, **Automatic** leaves the effort
  to the service in regular chat. The extension ignores a previously saved `Medium` value for K3.1 Pro.
  With the same protocol, `kimi-k3`, GLM-5.3, and GLM-5.3-flash offer `Low`, `High`, and `Max` with a `Max` default.
  For `deepseek-v4.1-flash` and `deepseek-v4-pro-0813`, the choices are `Low`, `High`,
  and `Max`, with `High` as the default when thinking is enabled.
  `deepseek-v4-pro`, `deepseek-v4-flash`, and GLM-5.2 offer `High` and `Max`.
  DeepSeek V3.2 over Messages maps `Low`, `Medium`, and `High` to `output_config.effort`.
- **Thinking mode** appears in **Manage Models** when the extension supports a toggle for that model and protocol.
  Over Chat Completions, `deepseek-v4.1-flash-1214` has thinking on by default.
  Like Kimi K2.5, Kimi K2.6 and `deepseek-v4.1-flash`, it supports `Enabled` and `Disabled` through `thinking.type`.
  Kimi K2.7 Code, `kimi-k3`, `kimi-k3.1-pro`, GLM-5.3, and GLM-5.3-flash have no toggle on this route.
  Qwen maps to `enable_thinking`, OpenAI-compatible GLM/MiMo/DeepSeek V4 controls map to
  `thinking.type`, and Anthropic DeepSeek V3.2 maps to the Anthropic `thinking` object. On GenStudio Cloud, Claude Opus
  4.6, 4.7, 4.8 and Sonnet 4.6 use adaptive thinking by default. Select `Disabled` to turn it off. `claude-sonnet-4-5-20250929` maps `Enabled` to
  budgeted extended thinking.

The stored value named `unset` is displayed as **Automatic**. Automatic does not always mean “send nothing”: a
profile may apply a verified safety default, replay-preservation control, or default reasoning effort. An explicit
effort is ignored while thinking is disabled.

VS Code renders these controls after model discovery returns the model's configuration schema. The inline reasoning
control updates when that model is selected; Manage Models shows the complete schema. A changed value is included in
the next request, not retroactively applied to a request already in flight.

For native Gemini, **Reasoning effort** sets `thinkingLevel`. With **Automatic**, Gemini 3 chooses its
own level. The extension sends `MEDIUM` for Gemini 4 Argon and `HIGH` for Hydrogen and Neon.
Neon's Agent support on GenStudio is unverified. **Max output tokens** sets `generationConfig.maxOutputTokens`.
The extension keeps returned thought summaries separate from the answer. Their display depends on the host.

For very long Gemini 4 replies, leave **Max output tokens** on **Model default** and set
`genstudio.gemini.longDecodeMaxTokens` in User Settings to `131072`, `262144` or `524288`.
The service must report enough output and context capacity and support [continuation](https://ai.google.dev/gemini-api/docs/long-decode?generate-content=true).
This reserves more room for thinking and output, leaves less room for input and can trigger multiple billable requests.
Text may arrive in batches. Keep `0` (default) to disable continuation.

These controls work in VS Code Stable without enabling proposed APIs.

### Agents window

If no GenStudio models appear with the Copilot harness, check that `chat.agentHost.byokModels.enabled` is enabled
in VS Code Settings. Restart the agent host if you change this setting.

If only some models are missing, check their tool support. The extension uses capability metadata and the
`genstudio.toolCallingModels` and `genstudio.disableToolCallingModels` overrides to determine Agent eligibility.

Use **GenStudio: Configure Agent Eligibility** from the Command Palette, the Models view toolbar, or a model's context
menu. Each exact model ID has three choices:

- **Automatic (Recommended)** checks tool support for the selected protocol. Models with unknown support remain
  available for ordinary chat.
- **Enable for Agent** adds an exact user override after warning that metadata cannot create upstream tool support.
- **Disable for Agent** prevents the model from appearing in Agent model pickers.

Hover over a model to see why Agent tools are available or unavailable. Agent eligibility overrides apply to
the model ID across all groups and deployments. The guided command does
not rewrite wildcard patterns because doing so could affect other models; edit wildcard settings directly when such a
pattern controls the selected ID. Configuration changes rebuild cached metadata and notify VS Code without refetching
the model catalog.

Use **Manage Models** to configure thinking mode, reasoning effort and output limits before opening an Agents session.
VS Code 1.130 omits these controls in the Agents window and identifies models by `vendor/model`. On that version,
keep only one GenStudio group per model ID. The newer bridge in VS Code 1.151 can preserve the group name when
available and forward the model's supported reasoning effort levels. It does not forward the full settings schema.

## Routing And Protocol Switching

The extension reads the models available to your key from `/v1/models`. Hover over a model in **GenStudio** > **Models**
to see its protocol, tool and image support, and where its token limits came from. On GenStudio Cloud,
when the service omits tool support, the extension checks the exact model profile before applying a family default.
For example, `deepseek-v4.1-flash-1017` defaults to Messages and `deepseek-v4.1-flash-1214` to Chat Completions.
Switching protocols reevaluates tool support. A tool-capable model needs a separate replay profile to indicate
support for restoring reasoning after a restart.

On GenStudio Cloud, `kimi-k3` and `kimi-k3.1-pro` default to Chat Completions. If you switch either model to
Anthropic Messages, keep Agent eligibility on **Automatic**. The extension recognizes tool support on both protocols.

For supported GPT models on GenStudio Cloud, the extension selects Responses and enables tools automatically.
Keep Responses for Agent mode. Switching to Chat Completions can cause tool requests to fail and prevents
replay of encrypted reasoning from Responses. Explicit protocol and tool settings still take priority.

| Protocol | `transport` | Path under the gateway root |
| --- | --- | --- |
| OpenAI Chat Completions | `openai` | `/v1/chat/completions` |
| Anthropic Messages | `anthropic` | `/v1/messages` |
| OpenAI Responses | `responses` | `/v1/responses` |
| Gemini GenerateContent | `vertex` | `/v1beta/models/{model}:streamGenerateContent?alt=sse` on GenStudio Cloud |

For Gemini on GenStudio Cloud, leave the protocol on automatic. The extension adds the streaming path
and query string. Private deployments keep their configured API base. The Models view shows tool and image
support separately. If a model cannot reliably read attachments, choose a model with image input enabled.

An explicit protocol choice takes priority. Otherwise the extension uses the model's preferred route, metadata
or model family, falling back to Chat Completions. If the deployment lists protocols in `supported_protocols`
and omits the preferred route, automatic selection favors a listed protocol with confirmed tool support.
An omitted protocol is unconfirmed and can still be selected manually. For the selected protocol, explicit
`protocol_capabilities` flags take priority over generic model metadata, including when a flag is `false`.

If your deployment supports Responses for a model that defaults to Chat Completions, select **OpenAI Responses** for that model and start a new chat. To set or reset one model's preference, see [Change a model's protocol](#change-a-models-protocol).

## Thinking mode

The model can return reasoning alongside an answer or a tool call. The extension saves this information separately
from the visible chat. When you continue the conversation, it matches each reply to the saved reasoning and sends it
back in the format the model expects. The following replay settings apply to the default GenStudio endpoints.

| Model | Protocol | What the extension can replay |
| --- | --- | --- |
| `kimi-k3`, `kimi-k3.1-pro`, `deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash`, `deepseek-v4-pro-0813`, `deepseek-v4-pro`, `mimo-v2.6-pro`, `qwen4-max` | Chat Completions | `reasoning_content` for ordinary replies and tool calls |
| `deepseek-v4.1-flash-1017`, `glm-5.3`, `glm-5.4`, `kimi-k3`, `kimi-k3.1-pro`, `minimax-m4`, `minimax-m2.7`, `qwen4-max` | Anthropic Messages | Ordered `thinking` blocks and their signatures, when present, for ordinary replies and tool calls |
| Claude Fable 5 and 5.1, Opus 4.6, 4.7, 4.8, 5 and 5.5, Sonnet 4.6 and 5.5 | Anthropic Messages | Signed thinking blocks, including those with empty text, and redacted blocks |
| `qwen4-max` | OpenAI Responses | Original output items including `reasoning_text` when present |
| GPT models that default to Responses | OpenAI Responses | Original output items, including `encrypted_content` when returned with a reply or tool call |
| Supported Gemini models | Gemini GenerateContent | `thoughtSignature` on the original text or function call part |

`qwen4-max` defaults to Chat Completions with thinking and history preservation enabled.
You can also select Messages or Responses for this model.

When Copilot requests a session title with a 32-token limit over Chat Completions, the extension
turns off thinking for `qwen4-max`. For `kimi-k3.1-pro`, thinking is always on. The extension uses
`Low` effort and allows up to 256 tokens for reasoning and the title combined. Lower model and user
limits still apply. This exception covers only title generation and refinement. Copilot keeps the
previous title if the response is incomplete.
You can check title generation and refinement separately in request diagnostics.

For example, when an Agent reads two files in parallel over Messages, the extension returns both results
in one message. Each result keeps its call ID so the model can tell which file it came from.

To change an existing override, use **GenStudio: Switch Model Protocol**.
Start a new conversation when changing protocols. An existing Chat Completions history cannot supply the
signed blocks for Messages.

The extension checks the call ID, tool name, arguments and preceding conversation before restoring reasoning
for a tool call. For ordinary replies it checks the reply text and preceding messages. It skips ambiguous matches. If the model accepts incomplete history, the conversation can continue. Some models require
reasoning alongside tool calls and may return an error like this when it is missing.

```
HTTP 400 — reasoning_content is required when the previous assistant message contains tool calls
```

If a required tool record is missing, the extension can also stop the request locally. Start a new conversation
to rebuild the history. The extension cannot restore reasoning that was never saved.

### Keeping the defaults

The built-in safety list covers `mimo-v2-pro`, `mimo-v2.5-pro`, `mimo-v2.5`, `mimo-v2-omni`, `mimo-v2-flash`, and
`deepseek-v4*`. The extension disables thinking on these routes when the model lacks a supported replay configuration.
For example, the default replay settings allow thinking for `deepseek-v4.1-flash-1214` over Chat Completions.
On GenStudio Cloud, `deepseek-v4.1-flash-1017` also defaults to thinking on over Anthropic Messages.
The extension replays the thinking blocks and signatures the model returns. A reply without thinking
can still be followed by another request. Other DeepSeek V4 models default to thinking off over Messages.

- Leave `genstudio.disableThinkingForModels` unchanged unless you need to disable thinking for a specific model.
  Adding `deepseek-v4*` disables thinking on matching models. The picker hides controls that cannot take effect.
  Check the model details or recent request diagnostics to see which rule applies.
- On GenStudio Cloud, `deepseek-v4.1-flash`, `deepseek-v4-pro-0813`, `deepseek-v4-pro`, and `mimo-v2.6-pro`
  default to Chat Completions with thinking and replay for ordinary replies and tool calls.
- After an upgrade, the extension may list models affected by a legacy user setting.
  **Restore Recommended Settings** restores defaults only for those models on supported routes.
  **Keep My Settings** or closing the prompt keeps your rules. Both choices leave settings files intact.
  Workspace overrides take precedence.
- The [built-in replay list](#configuration) covers the models in the table. You don't need to add them again.
- Keep `genstudio.thinkingReplayStore` set to `"localEncrypted"` to restore matching reasoning after a reload. Continue the same conversation with the same deployment, API key, endpoint, model and protocol. When VS Code identifies a Copilot session, another window in the same VS Code profile can handle the next request without losing its reasoning. Requests without a usable conversation identifier cannot restore reasoning from disk. Run **GenStudio: Show Diagnostics** to check the Copilot cache and recent requests.
- To change how reasoning is saved or remove it for a particular model, see [Manage local reasoning history](#manage-local-reasoning-history).

### Replay fields by protocol

- Chat Completions uses `assistant.reasoning_content` for supported MiMo, DeepSeek, GLM, Kimi, and Qwen models.
  Some profiles also send a preservation setting, such as `thinking.clear_thinking: false` for GLM,
  `thinking.keep: "all"` for Kimi K2.6, or `preserve_thinking: true` for Qwen. The Kimi K3 and K3.1 Pro profiles
  omit `thinking.keep`.
- MiniMax split profiles use `reasoning_split: true` and replay `assistant.reasoning_details`.
- Anthropic Messages uses the original thinking blocks and any matching signatures. The extension restores
  ordinary replies and tool calls for the Messages entries in the table. For Claude, the extension needs
  a conversation ID and matching system instructions, tool definitions, tool choice and earlier messages.
  Editing an earlier message prevents reuse of signatures for replies that followed it. Claude 5 models decide whether to return thinking blocks. Other supported Messages profiles use tool call IDs.
- **Responses** sends the conversation history with `store: false` and no `previous_response_id`. When reasoning replay
  is enabled, the extension saves matching output items from `response.completed` for ordinary replies and tool
  calls, including parallel calls. It resends the original items with their IDs, summaries and
  `encrypted_content` when present. For unmatched turns, the extension sends only visible messages and tool data.
  Seeing `encrypted_content` in the request confirms client replay. It cannot tell you whether the server used it.
- **Gemini GenerateContent** returns parallel tool results together in the original call order. The extension
  matches each result with the original function name and ID, when present. On models with image input,
  tools can also return PNG, JPEG and WebP images. If a previous tool signature is missing from history,
  check what ran before starting a new chat.
  If GenStudio Cloud rejects a signed empty text block in a regular reply and retries are enabled,
  the extension retries once without such blocks. After a successful retry, it skips only the block
  identified in the error on later requests in the same chat. The extension remembers up to 256
  rejected blocks by fingerprint in memory and forgets them on reload. Tool signatures and the
  original local history stay intact.

## Common procedures

### Refresh model discovery and test connectivity

**Check the current setup.** Run **GenStudio: Show Diagnostics** in the Command Palette or select **Show Diagnostics**
under **GenStudio** > **Models** > **Actions**. The read-only report uses local data and sends no model requests.
Check the provider groups, discovery status and local reasoning storage. Run the command again to update the report.
It omits API keys, prompts and reasoning text. Review model IDs before sharing it.

**Find a model.** Run **GenStudio: Refresh Models** to retry discovery for all resolved provider groups.
You can cancel the refresh. If it fails, the last successful list remains available. Choose **Manage Models**
or **Open Logs** from the error notification. In **Models**, hover over a model to check the group, protocol,
Agent eligibility, image input and token limits.

**Test a connection.** Right-click a model in **Models** and select **Test Model Connection**.
Alternatively, run **GenStudio: Test Model Connection** and choose a visible model. Check the group and protocol
before confirming. Choose **Test Connection** for a short request. For models with tools enabled,
choose **Test Tool Calling** to check whether the model requests a simulated tool and repeats its
random result. This sends up to two requests. Neither test runs real tools or sends your files or
chat history. Both may incur charges.

VS Code keeps the names of its provider groups private. The extension shows numbered labels such as
**Provider configuration 1** in the Models view and the confirmation dialog. For multiple accounts,
start the test from the model row for the intended group.

**Test Connection** checks HTTP acceptance. For Gemini it also checks for a complete streamed text reply.
A tool test checks one round trip. It cannot confirm that Agent has permission to run a particular tool.

If a test times out, the notification tells you which request timed out and how far it got.
Each request has its own 30-second limit (60 seconds for a native Gemini tool test). Tests never
retry automatically. Select **Copy Diagnostic Report** to check the HTTP status, trace ID and
stream timing when available. A timeout before headers leaves no server trace ID in the report.

### Handle a rate limit

If a chat request returns HTTP 429, the extension checks the provider’s error code and type first.
When a quota message says the limit will reset shortly, the extension can retry before a reply starts.
Select **Cancel** in the notification to stop waiting. If the service reports insufficient funds or
exhausted credit, check your account before trying again. To see each attempt and its trace ID, run
**GenStudio: Copy Diagnostic Report**.

By default, `genstudio.retry.max_attempts` includes the first request and allows three attempts in total.
The extension honors a positive `retry-after-ms` or `Retry-After`, in that order. It stops if the requested
wait exceeds 10 seconds. Without a usable hint, waits start at `interval_ms` (1,000 ms) and double
with ±10% jitter, up to 10 seconds by default. Set `genstudio.retry.enabled` to `false` to disable these retries.

Copilot can call the provider again after a failure. Within one extension host, GenStudio skips up to
five identical callbacks in the same identified chat for up to 30 seconds. This can also affect an immediate
manual retry. If that happens, wait 30 seconds and send the message again. A reply that stops after
streaming starts needs [separate troubleshooting](#investigate-an-interrupted-reply).

### Investigate an interrupted reply

Select **Copy Diagnostic Report** in the failure notification to copy that request's JSON report.
If you dismissed it, run **GenStudio: Copy Diagnostic Report** and select the request by time, model
and type. Check the model and request IDs before sharing. Nothing is uploaded automatically.

**Show Diagnostics** lists the last 50 requests in this window, including background chats, connection
tests and tool tests. A tool test groups the call and the result under one ID so you can see which step failed.

After a restart, run **GenStudio: Copy Diagnostic Report** in the same VS Code profile.
The extension keeps encrypted summaries of up to 10 failed or incomplete requests from the past
seven days on this device. It removes expired entries on activation, read or write.
If secure storage is unavailable, copy the report before reloading the window.

**GenStudio: Clear Diagnostic History** clears this window's recent requests, saved failures and saved prompt comparisons.
It leaves other open windows' in-memory lists, output logs, chats and reasoning history intact.

The GenStudio output log also records request summaries. Each report links the local request ID to its HTTP attempts,
gateway trace IDs when available, stream events, finish reason, tool handoffs and retry decisions.
HTTP 200 alone cannot confirm completion. A submitted tool call means Copilot received a request to
run a tool. Check the chat for its actual result before repeating an operation.

Check `request.outcome` for the overall result. For example, a Gemini request can return HTTP 400
and then succeed on an `empty_text_retry`. The retry omits signed empty text blocks from earlier
replies and keeps the tool call signatures. If the outcome is `completed`, the request succeeded
and stays out of the saved failure list. `replay.omittedEmptySignatures` counts blocks omitted on this
retry. `replay.skippedRejectedSignatures` counts blocks skipped before sending because of earlier
rejections in this chat.

Token counts come from the service. Missing counters are marked separately. A failed retry appears in
both categories. Use `usage.all` for the combined observed counts. These figures can include discarded
output and do not determine your bill. Reports omit prompts, tool arguments, results and signature values.

### Recover from a missing Gemini tool signature

The extension checks the first function call in each Gemini reply before submitting any calls.
If its required signature is missing, the default `safe` policy permits one new generation after
a complete `STOP` and only before any output reaches Copilot. It keeps signatures on their original parts
and discards the rejected reply. No signature retry runs during long decode, after cancellation, after
a tool handoff or when delivery is uncertain. The retry uses the remaining `genstudio.retry.max_attempts`
budget and may incur charges. Set `genstudio.gemini.signatureRetry` to `off` to disable it.

If the retry fails, follow the notification for the final error. **Copy Diagnostic Report**
includes both attempts so you can see what triggered the retry and why it failed.

Two experimental user settings can help when a model writes a short introduction before calling tools.

- `genstudio.gemini.toolBufferMs` defaults to `0`. Choose `1000` or `2000` to hold up to 4 KiB of initial
  output while checking the reply. This can delay the first visible text even on successful requests.
- `genstudio.gemini.signatureRetry` set to `matchPrefix` also allows one retry after up to 4 KiB of plain
  text. The new reply must begin with exactly the same text. The extension skips the repeated prefix.
  If the text differs, ends early or exceeds the comparison buffer, it stops before submitting any tools.

### Include, exclude, or restore models

Model visibility has two layers. Use the **GenStudio** activity bar's **Models** tree to control what the extension returns
to VS Code:

- Run **GenStudio: Exclude GenStudio Model from Provider List** or use the eye icon on an included model row.
- Run **GenStudio: Include GenStudio Model in Provider List** or use the eye icon on an excluded row. Including a model
  explicitly overrides a matching `genstudio.hiddenModelPatterns` entry.
- Run **GenStudio: Reset GenStudio Provider Model Filters** to clear explicit inclusions, exclusions, and hidden patterns.
  This is a show-all reset, so every discovered model becomes provider-visible. To restore the extension's packaged
  hidden-pattern defaults later, reset `genstudio.hiddenModelPatterns` itself in VS Code Settings.

Then use **GenStudio: Open VS Code Manage Models** to control which provider-visible models appear in VS Code pickers.
Changing one layer does not change the other.

### Configure Agent eligibility

Run **GenStudio: Configure Agent Eligibility** from the Command Palette, Models-view toolbar, or a model row. Choose
**Automatic** to follow API and extension metadata, **Enable for Agent** to assert support for one exact model ID, or
**Disable for Agent** to keep that ID out of Agent pickers. Enabling only changes advertised metadata; it cannot add
tool support to the upstream model. If a wildcard setting controls the ID, the command directs you to Settings rather
than silently changing a rule that may affect other models.

### Change a model's protocol

1. Run **GenStudio: Switch Model Protocol**. Choose the model under the intended deployment or group.
2. Choose **OpenAI Chat Completions**, **Anthropic Messages**, **OpenAI Responses** or, where available,
   **Gemini GenerateContent**. Use **Reset exact override** to restore automatic selection or the next matching rule.
3. Hover over the model in **GenStudio** > **Models** to check its protocol, then start a new chat.

For an additional deployment, the command saves only that model's choice in its profile. For default groups,
it saves an exact model ID in the user setting `genstudio.modelRoutes`, ahead of matching wildcard rules.
Changing protocols removes a previous URL override for that exact rule.

### Manage local reasoning history

Open **GenStudio: Manage Thinking Replay Cache** from the Command Palette or use the history icon in **Models**.

- **Storage details** shows the active mode, entry count, size before encryption and retention limits.
- Choose **Copilot sessions in this VS Code profile** for identified Copilot chats across windows. Choose **Current workspace** for other requests and older records. Windows without a folder have a separate cache. Older records stay in their original scope and do not transfer to the Copilot cache.
- Clear one model or all models in the selected scope. Check the scope before confirming. Clearing applies to all accounts in that scope and leaves VS Code chats and server data intact.
- Switching to memory only changes the setting for all workspaces. The extension clears the profile cache and the caches of open workspaces. It clears other workspace caches as you open them in this mode. In-memory reasoning stays in the serving window and is unavailable after a reload or a switch to another serving window. Switching back to encrypted storage starts a new cache for future replies.

After clearing, start a new chat if your model requires previous reasoning.

Run **GenStudio: Show Diagnostics** to check reasoning replay for ordinary replies and tool calls. Check the model
and protocol first. The latest request in this window can come from another chat or a background task.
If the report shows **Latest request with assistant history**, check that entry for replay. For example,
**Tool turns: 2/3** means the extension sent reasoning for two of the three eligible tool turns.
Messages counts blocks with both text and a signature separately from signed blocks with empty text. Responses counts
turns with `encrypted_content`. A response can complete even when replay is partial.

After automatic compaction, check the first request marked **Compacted history prefix detected**.
The extension can restore reasoning for turns Copilot kept alongside the summary when it can verify
the original history and any tool results. Turns replaced by the summary stay out of the request.
For `qwen4-max` on GenStudio Cloud with Chat Completions, the extension also checks replies and
tool calls kept after Local applies a background summary. It skips reasoning it cannot match to the
same workspace, session and history.

The active harness decides when to compact. Near the input limit, run `/compact` before asking
the agent to read a large file, or specify the lines you need. If even the summary request exceeds
the limit, start a new chat with the key details.

### Review or remove local usage records

The status bar shows this request's input as a percentage of the VS Code input budget.
**Est.** marks an estimate that may omit restored reasoning.
When the service reports a usable input count, the label
changes to **API**. Otherwise the estimate stays visible. Hover to see the token counts.

For `qwen4-max` on GenStudio Cloud over Chat Completions, the extension accounts for
long Chinese passages, code and tool results when estimating input. Local uses its
own message tokenizer to decide when to compact, so the timing can differ from
what the status bar suggests.

In **GenStudio** > **Usage**, expand a model and protocol to review cache reads, writes and first-token latency.
**Cache read share** divides total tokens read from the service’s prompt cache by total input tokens across
requests with complete cache counts. **Cache coverage** shows how many requests qualified. A dash means the
data was unavailable. Gemini reports cache reads through `cachedContentTokenCount` when available. These figures do not measure local reasoning recovery.

For Claude over Anthropic Messages, the extension sorts tool definitions by name. If VS Code lists
the same tools in a different order after a reload, the request still starts with the same definitions.
The extension marks tools, system instructions and up to two recent user messages or tool results
for prompt caching. It preserves any cache breakpoints already in the request.

If you often pause for more than five minutes between turns, open **User Settings**, search for
`genstudio.claudePromptCacheTtl` and select `1h`. The extension sets `cache_control.ttl` to
`"1h"` on the breakpoints it adds and sends `anthropic-beta: extended-cache-ttl-2025-04-11`.
The default `"5m"` omits both the explicit TTL and this beta flag. One-hour writes may cost more.
GenStudio pricing for these writes is unconfirmed.

For any model using Anthropic Messages, open **GenStudio: Show Diagnostics** to compare a request
with the last completed request for that model in the same chat. Check for changes to tools, tool choice,
system instructions, reasoning settings or earlier messages. A question mark means the service did not
report a usable count.

For example, a new chat may show a cache read even when there is no earlier request to compare.
The service may have reused a matching prompt from another chat. The read count alone cannot
identify which chat populated the cache.

For Claude, the report shows the requested TTL and how many tokens the service read from the cache.
When the service provides a breakdown, you can also see how many tokens it wrote to each cache
(5 minutes or 1 hour). Requesting an hour does not guarantee a cache hit throughout that hour.
The time between requests alone cannot explain a miss.

For example, if only new messages were appended and cache reads dropped to zero within seconds, the
cause is still unknown. Use **GenStudio: Copy Diagnostic Report** to share the comparison and available
trace IDs with support. For Messages chats, `request.cacheRequest` lists the breakpoint locations
in order. Two `user` entries mean that two user content blocks have cache markers. The report also
shows whether the HTTP `session-id` header and the `metadata.user_id` field were present. It omits
both values.

For comparisons across reloads, the extension encrypts fingerprints, timestamps and message counts locally
for up to 50 sessions. It discards records aged 24 hours or more on activation, read or write. These records
contain no prompt text or signatures. In memory-only mode, comparisons stay in the current window.

When VS Code supplies a conversation ID, the extension sends an opaque `session-id` with Chat Completions,
Messages, Responses and Gemini requests, including requests to custom gateways. Supported GPT models on GenStudio
Cloud also receive a separate `prompt_cache_key` over Responses. Both values stay stable across restarts,
even in memory-only mode. For recognized Copilot sessions they also stay stable when another window handles the request. Changing the API key, deployment, model, protocol or endpoint changes them.
The extension never sends the original conversation ID. Cache reuse depends on the service and the shared prompt prefix.

Use **Export CSV** to save usage records, or **Reset** and confirm to remove them.

## Command reference

Open the Command Palette and type `GenStudio:` to find every extension command:

| Command Palette title                                     | Command ID                            | What it does                                                                                                                              |
| --------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **GenStudio: Refresh Models**                             | `genstudio.refreshModels`             | Cancels active model discovery and explicitly retries all resolved provider groups with cancellable progress.                             |
| **GenStudio: Show Diagnostics** | `genstudio.showDiagnostics` | Open a read-only report of the local setup, discovery and latest request. |
| **GenStudio: Copy Diagnostic Report** | `genstudio.copyDiagnosticReport` | Choose one request and copy its diagnostic summary. |
| **GenStudio: Clear Diagnostic History** | `genstudio.clearDiagnosticHistory` | Clear recent requests in this window and saved failures and prompt comparisons for this profile. |
| **GenStudio: Test Model Connection** | `genstudio.testModelConnection` | Confirm a connection test or simulated tool call. Both may incur charges. |
| **GenStudio: Exclude GenStudio Model from Provider List** | `genstudio.hideModel`                 | Prompts for an included model, or acts on the selected Models-tree row, and excludes that ID before models are returned to VS Code.       |
| **GenStudio: Include GenStudio Model in Provider List**   | `genstudio.showModel`                 | Prompts for an excluded model, or acts on the selected Models-tree row, and force-includes that ID even when a hidden pattern matches it. |
| **GenStudio: Reset GenStudio Provider Model Filters**     | `genstudio.showAllModels`             | Clears `hiddenModels`, `hiddenModelPatterns`, and `visibleModels`, making every discovered model provider-visible.                        |
| **GenStudio: Switch Model Protocol** | `genstudio.switchModelProtocol` | Select or reset an exact model's protocol in the chosen deployment or default groups. |
| **GenStudio: Manage Deployments and Accounts** | `genstudio.manageDeployments` | Add a deployment, replace its API key or remove it. |
| **GenStudio: Configure Agent Eligibility**                | `genstudio.configureAgentEligibility` | Sets an exact model ID to Automatic, Enable for Agent, or Disable for Agent while preserving wildcard settings.                           |
| **GenStudio: Open GenStudio Settings**                    | `genstudio.openSettings`              | Opens VS Code Settings filtered to `genstudio.*`. It does not manage API keys.                                                            |
| **GenStudio: Add Provider Group**                         | `genstudio.addProviderGroup`          | Explains Group Name and safe naming choices, then opens VS Code's Language Models window after confirmation.                              |
| **GenStudio: Open VS Code Manage Models**                 | `genstudio.openManageModels`          | Opens VS Code's Language Models window for provider groups, secrets, model visibility, and per-model controls.                            |
| **GenStudio: Open GenStudio Logs**                        | `genstudio.openLogs`                  | Opens the `GenStudio` output channel.                                                                                                     |
| **GenStudio: Manage Thinking Replay Cache**               | `genstudio.manageThinkingReplayCache` | Check storage, change how reasoning is saved, or clear one model or all models.                                                           |
| **GenStudio: Clear Thinking Replay Cache**                | `genstudio.clearThinkingReplayCache`  | Confirm removal of local reasoning for all models in the displayed scope.                                                                 |

## Stable API Policy

The Marketplace manifest declares no `enabledApiProposals` and contains no proposed-API launch flags.

The extension uses stable VS Code APIs. It also checks the following optional metadata accepted by current Stable builds.

- `isBYOK` exports Agent-eligible GenStudio models to the Agents-window bridge.
- `isUserSelectable` keeps eligible GenStudio models visible in the picker.
- `configurationSchema` exposes the complete controls in Manage Models and the reasoning-effort control inline.
- Runtime request options `configuration` / `modelConfiguration` carry selected model controls back to the provider.

These fields are centralized in `src/grayLanguageModelMetadata.ts` and covered by `npm run validate:stable-gray`.
The guard also checks model identity and reasoning effort support in the Agents window bridge when a local VS Code source checkout is available. Revalidate this surface on every VS Code Stable update.

The extension does not depend on the following private or proposed features.

- Copilot private commands or extension IDs
- `languageModelProxy`
- `targetChatSessionType`
- `requiresAuthorization`
- `isDefault`
- `editTools`

A guarded runtime detector for `LanguageModelThinkingPart` remains for development/custom hosts, but replay correctness and HTTP 400 mitigation do not depend on proposed APIs.

## Troubleshooting

### Upgrade From An Older Version

Run **Developer: Reload Window** in each open VS Code window after updating. Your existing chats, provider
groups and saved API keys stay in place. A group named `InfiniAI` can keep its name.

- **Resuming a Claude chat after upgrading from 0.7.2.** Keep your current chat. The extension can
  replay signed blocks from new replies. It cannot reconstruct signatures that earlier versions did
  not save. The first completed request establishes a baseline for cache comparisons.
- **Continuing a chat.** With [local encrypted storage](#manage-local-reasoning-history), new reasoning
  records for identified Copilot sessions are available across windows in the same VS Code profile.
  Version 0.7.1 leaves the encrypted records from 0.7.0 in their original workspace. It does not copy
  them into the new cache. If a model requires missing reasoning from an earlier tool call, start a new chat.
- **Checking a connection.** The Chat Participant was removed in 0.7.1. Use **GenStudio: Show Diagnostics**
  or **GenStudio: Test Model Connection** in the Command Palette. You can also
  [refresh the model list and test a connection](#refresh-model-discovery-and-test-connectivity) in **Models**.
- **Upgrading from a version before 0.7.0.** The extension removes the old plaintext reasoning cache
  when you open each workspace. Existing keyboard shortcuts still work. For new shortcuts, use the
  [GenStudio command IDs](#command-reference).
- **Settings.** Existing `infiniai.*` preferences still apply. At the same scope, an explicit `genstudio.*` value
  takes priority. Existing URLs in User Settings still work when `genstudio.gatewayUrl` is empty. The extension
  ignores gateway and routing overrides in workspace settings. Review the [gateway settings](#configuration)
  before moving trusted values to User Settings.
  To reset an override, remove it under both setting names and reload the window.

### API Key Or Provider Group Needs Attention

For an additional deployment, use **GenStudio: Manage Deployments and Accounts** to replace its key.
For a default group, follow these steps.

1. Run **GenStudio: Open VS Code Manage Models**.
2. Open the GenStudio provider-group action menu and select **Update API Key** to replace the secret.
3. Run **GenStudio: Refresh Models**, then [test the model connection](#refresh-model-discovery-and-test-connectivity).
4. If the group itself is no longer usable, select **Delete**, confirm, and create it again through **Add Models** >
   **GenStudio**.

Do not look for the key in **GenStudio: Open GenStudio Settings** or `settings.json`; VS Code owns provider-group
credentials. See [API key management](#api-key-management) for default group actions.

### No Models Appear

Check these in order:

1. Check the profile under **GenStudio: Manage Deployments and Accounts**, or run **GenStudio: Add Provider Group** for a new default group. For an existing group, run **GenStudio: Open VS
   Code Manage Models** and use **Update API Key** if its credential may be stale.
2. Run **GenStudio: Refresh Models**. The operation is cancellable and a failure includes direct **Manage Models** and
   **Open Logs** remedies.
3. Run **GenStudio: Show Diagnostics** to check provider groups and discovery status.
4. Check the gateway for that deployment. For default groups, check `genstudio.gatewayUrl` before any legacy discovery URL.
5. Run **GenStudio: Reset GenStudio Provider Model Filters**, then check model visibility in VS Code's Language Models
   window. These are [independent visibility layers](#include-exclude-or-restore-models).
6. Run **GenStudio: Open GenStudio Logs** for the sanitized discovery error. Reload the window only if the provider group
   itself does not re-resolve.

### Requests fail after switching protocols

Check the deployment and protocol in **Models**. Confirm that the gateway accepts the [corresponding path](#routing-and-protocol-switching).
Use **GenStudio: Switch Model Protocol** > **Reset exact override** to remove a manual choice.
For default groups, also check matching wildcards in `genstudio.modelRoutes`.

### Logs Need To Be Shared

Use the `GenStudio` output channel, but redact before sharing. Logs are designed to avoid API keys, prompts, tool results, image data, auth headers, and full response bodies. Still review them for organization-specific endpoint names or model IDs.

## Contributing

Issues and pull requests are welcome:

- [GitHub Issues](https://github.com/drewzhao/infini-ai-copilot/issues)

See [CONTRIBUTE.md](CONTRIBUTE.md) for architecture and release guardrails.

## License

[MIT License](LICENSE)
