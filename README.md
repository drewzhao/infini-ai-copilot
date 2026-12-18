# GenStudio Provider for Copilot

Use GenStudio models in VS Code Chat and run `@genstudio /doctor` to check your setup. The provider uses stable VS Code APIs and works without the standalone `github.copilot-chat` extension or Copilot private APIs. The Marketplace manifest declares no proposed API dependency. Replaying `reasoning_content` works even when the optional `LanguageModelThinkingPart` runtime probe is unavailable.

**Upgrading from InfiniAI?** Keep your provider groups and saved API keys, even if a group still shows `InfiniAI`. The extension reads existing `infiniai.*` settings automatically. At the same scope, an explicit `genstudio.*` setting takes precedence. Use `@genstudio` in Chat. Existing keybindings still work. For new shortcuts, use the [GenStudio command IDs](#command-reference).

## Documentation

- [Quick start](#quick-start)
- [Provider groups and Group Name](#provider-groups-and-group-name)
- [API key management](#api-key-management)
- [Configuration](#configuration)
- [Model controls and Agents](#model-picker-controls)
- [Routing and protocol switching](#routing-and-protocol-switching)
- [Thinking and replay](#thinking-mode)
- [Common procedures](#common-procedures)
- [Manage local reasoning history](#manage-local-reasoning-history)
- [Review or remove local usage records](#review-or-remove-local-usage-records)
- [Command reference](#command-reference)
- [Troubleshooting](#troubleshooting)

## Quick start

1. Install the extension from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=drewzhao.infiniai-copilot).
2. Open the Command Palette (`Cmd+Shift+P` on macOS or `Ctrl+Shift+P` on Windows/Linux) and run **GenStudio: Add Provider Group**. Read the Group Name guide, then select **Open Language Models**.
3. In the Language Models window, select **Add Models**, then **GenStudio**.
4. Accept the default **Group Name** `GenStudio` when using one API key, or enter a descriptive name such as `Work` or `Personal` when using multiple keys. Then enter your GenStudio API key.
5. Return to Chat and select a GenStudio model from the model picker.

For the [verified GenStudio models](#thinking-mode), keep the defaults. The extension selects the protocol and
reasoning settings automatically. You can resume a matching conversation after restarting VS Code Stable without
setting any system environment variables.

VS Code provider groups are the only source of GenStudio credentials. The provider returns cached models immediately
and performs model discovery in the background, so an upstream timeout or failure does not hold VS Code's provider
sequence open. Run **GenStudio: Refresh Models** for an explicit, cancellable retry.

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

For this extension, the API key is group-specific. Settings such as `genstudio.baseUrl`, `genstudio.modelDiscoveryUrl`,
and `genstudio.modelRoutes` remain ordinary VS Code settings and are not independently scoped to each group.

The standard VS Code model picker preserves group-to-credential bindings. The Agents window cannot reliably distinguish
two GenStudio groups that expose the same model ID, so use only one group for that model in Agent experiences.

### API key management

Manage provider groups and credentials in VS Code's Language Models window.

| Goal                                    | Procedure                                                                                                                                                                                                                     |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add an API key                          | Run **GenStudio: Add Provider Group**, read the guide, select **Open Language Models**, then choose **Add Models** > **GenStudio**. Accept or edit the [Group Name](#provider-groups-and-group-name), then enter the API key. |
| Replace an API key                      | Open the action menu for the GenStudio provider group and select **Update API Key**.                                                                                                                                          |
| Rename a provider group                 | Open the provider-group action menu and select **Rename Group**.                                                                                                                                                              |
| View the non-secret group configuration | Select **Open in Language Models (JSON)**. The API key remains secret and is not managed in that JSON file.                                                                                                                   |
| Remove an API key and group             | Select **Delete** from the provider-group action menu and confirm. VS Code removes the group and its stored secret.                                                                                                           |
| Fully reset a key                       | Delete the provider group, then use **Add Models** > **GenStudio** to create it again.                                                                                                                                        |

There is no separate GenStudio command to set, remove, sign out, or reset an API key. **GenStudio: Open GenStudio
Settings** opens ordinary `genstudio.*` settings and cannot display or modify provider-group secrets.

### Where to find GenStudio

- The **GenStudio** activity bar contains a **Models** tree for provider-group status, model refresh, provider filtering,
  guided provider-group setup, direct access to VS Code Manage Models, per-model Agent eligibility, and protocol
  switching.
- Its **Usage** view contains the **Local Usage** dashboard, records streamed request usage locally, and provides
  **Export CSV** and **Reset** actions. Resetting records requires confirmation.
- The `@genstudio` Chat participant provides diagnostics and connectivity tests. It is not a replacement chat assistant;
  see the [chat diagnostics reference](#chat-diagnostics).
- **Help: Get Started** > **Get Started with GenStudio** reopens the provider-group and model-verification walkthrough.

## Requirements

- VS Code `^1.130.0`
- A valid GenStudio API key from [the GenStudio console](https://cloud.infini-ai.com)
- Node.js and npm for local development

The extension uses VS Code's built-in Chat and language model provider APIs. No standalone Copilot Chat extension is required.

## Development

This repository uses npm as the only package manager.

```bash
npm ci
npm run lint
npx prettier --check .
npm run compile
npm test
npm run catalog:normalize
npm run build
```

`npm run catalog:normalize` runs `scripts/normalize-genstudio-catalog.mjs` on the static snapshot in `reports/list-models.json`. It regenerates `src/generated/genstudioCatalogMetadata.generated.ts` and `reports/genstudio-model-metadata.generated.json`. The extension uses the built-in metadata at runtime without fetching the snapshot.

To run the extension locally:

1. Open this repository in VS Code `1.130+`.
2. Press `F5` to launch the Extension Development Host.
3. In the development host, use the model picker to add GenStudio models or run `@genstudio /doctor`.

## Activation And Logging

The manifest keeps activation lazy. VS Code automatically activates the extension when its stable language model
provider or chat participant contribution is needed, or when a GenStudio view or command is opened.

Logs are written to a VS Code `LogOutputChannel` named `GenStudio`. The extension redacts secrets, prompts, tool results, image data, auth headers, and full response bodies.

Useful log fields include request id, model id, provider transport, endpoint host/path, HTTP status, retry attempt, elapsed time, streamed bytes, and finish reason.

## Configuration

Common settings:

- `genstudio.baseUrl`: OpenAI-compatible API base URL. Defaults to `https://cloud.infini-ai.com/maas/v1`.
- `genstudio.anthropic.baseUrl`: Anthropic-compatible API base URL. Defaults to `https://cloud.infini-ai.com/maas`.
- `genstudio.modelDiscoveryUrl`: Optional absolute URL for model discovery. Empty uses `https://cloud.infini-ai.com/maas/v1/models`.
- `genstudio.modelDiscoveryTimeoutMs`: Full model-discovery timeout, including response-body download and parsing. Defaults to 15 seconds.
- `genstudio.modelCacheTtlMs`: Model discovery cache TTL in milliseconds. Set `0` to refresh every request.
- `genstudio.modelRoutes`: Optional model routing overrides. Each item supports `pattern`, `transport` (`"openai"`, `"anthropic"`, or `"vertex"`), and optional `baseUrl`. The **GenStudio: Switch Model Protocol** command is the safer editor for exact OpenAI/Anthropic per-model overrides.
- `genstudio.imageInputModels`: Force-enable image input for matching model IDs. Supports `*` wildcards.
- `genstudio.disableImageInputModels`: Force-disable image input for matching model IDs. Supports `*` wildcards.
- `genstudio.toolCallingModels`: Force-enable tool calling and VS Code Agent eligibility for matching model IDs. The
  extension includes exact evidence-based fallbacks for models verified by API probes but not marked as tool-capable
  by the live catalog. It also advertises every `claude-*` model as Agent-capable by default. Prefer **GenStudio:
  Configure Agent Eligibility** for exact IDs; use this setting directly for advanced wildcard patterns. An explicit
  live/catalog value remains authoritative unless this user setting overrides it. The Claude family default controls
  picker eligibility; it does not certify that every upstream GenStudio Claude route is currently reachable.
- `genstudio.disableToolCallingModels`: Force-disable tool calling and Agent eligibility. This list wins over `genstudio.toolCallingModels`. Models with no live, catalog, or user confirmation default to no tool calling instead of being advertised optimistically.
- `genstudio.disableThinkingForModels` disables thinking for the models you list if they support this control.
  An explicit pattern takes priority over the built-in replay settings. See [Thinking mode](#thinking-mode).
- `genstudio.enableThinkingRoundTripForModels` enables reasoning replay for models with a supported protocol and
  replay profile. Both settings accept case-insensitive `*` patterns. The default replay list includes
  `kimi-k2-thinking`, `kimi-k2.5`, `kimi-k2.6`, `kimi-k2.7-code`, `kimi-k2.7-code-highspeed`, `kimi-k3`,
  `kimi-k3.1-pro`, `deepseek-v4-pro`, `deepseek-v4-flash`, `deepseek-v4.1-flash-1214`, `deepseek-r1`,
  `deepseek-v3.2-thinking`, `mimo-v2*`, `glm-5*`, `glm-4.7*`, and `minimax*`.
- `genstudio.thinkingReplayStore` controls local reasoning history. The default `"localEncrypted"` encrypts each record in `thinking-replay-v3.jsonl` with AES-256-GCM using a key derived from a secret in VS Code SecretStorage. If key storage is unavailable, the extension uses memory only. The cache retains up to 2,000 entries or 16 MB for up to seven days. On upgrade, the extension removes old unencrypted caches in the active storage directory. Previous `"localPlaintext"` settings use encrypted storage.
- `genstudio.retry`: Retry policy for retryable network and HTTP failures.
- `genstudio.delay`: Fixed delay between requests, in milliseconds.

Model visibility has two independent layers:

1. The GenStudio provider filter (`genstudio.hiddenModels`, `genstudio.hiddenModelPatterns`, and
   `genstudio.visibleModels`) controls which discovered models the extension returns to VS Code. The Models tree edits
   this layer.
2. **VS Code Manage Models** controls whether a returned model is shown in VS Code pickers. Use
   **GenStudio: Open VS Code Manage Models** for this layer.

An extension-filtered model cannot appear in Manage Models because VS Code never receives it. Conversely, a model
hidden in Manage Models can still appear as included in the GenStudio Models tree.

## Model Picker Controls

The extension exposes stable-safe model configuration through VS Code:

- **Max output tokens** appears in **Manage Models** and caps the response length. The model default sends no cap.
  Persisted values above a model's current advertised maximum are ignored rather than sent upstream.
- **Prompt budget** is advertised separately from the provider's absolute max completion window. Long-context models keep a practical 16K output reserve for interactive chat, so Copilot Chat does not compact early just because a provider allows very large completions. The advertised and default-request output ceiling is additionally capped at a practical 32768 tokens even when a provider publishes an output limit equal to the whole context window; explicit per-model configuration can still select the provider's full output ceiling.
- **Reasoning effort** appears in **Manage Models** and, for the selected model, in VS Code's inline **Thinking
  Effort** control. With Chat Completions, `kimi-k3.1-pro` and `deepseek-v4.1-flash-1214` offer `Low`, `Medium`,
  `High`, and `Max`. Leave **Automatic** selected to let the service choose the effort. The extension omits
  `reasoning_effort` for these two models in that case.
  With the same protocol, `kimi-k3`, GLM-5.3, and GLM-5.3-flash offer `Low`, `High`, and `Max` with a `Max` default.
  For `deepseek-v4.1-flash`, `deepseek-v4-flash-0731`, and `deepseek-v4-pro-0813`, the choices are `Low`, `High`,
  and `Max`, with `High` as the default when thinking is enabled.
  `deepseek-v4-pro`, `deepseek-v4-flash`, and GLM-5.2 offer `High` and `Max`.
  DeepSeek V3.2 over Messages maps `Low`, `Medium`, and `High` to `output_config.effort`.
- **Thinking mode** appears in **Manage Models** when the extension supports a toggle for that model and protocol.
  Over Chat Completions, `kimi-k3.1-pro` and `deepseek-v4.1-flash-1214` have thinking on by default.
  Like Kimi K2.5, Kimi K2.6 and `deepseek-v4.1-flash`, they support `Enabled` and `Disabled` through `thinking.type`.
  Kimi K2.7 Code, `kimi-k3`, GLM-5.3, and GLM-5.3-flash have no toggle on this route.
  Qwen maps to `enable_thinking`, OpenAI-compatible GLM/MiMo/DeepSeek V4 controls map to
  `thinking.type`, and Anthropic DeepSeek V3.2 maps to the Anthropic `thinking` object. Confirmed Claude Opus
  4.6/4.7 and Sonnet 4.6 profiles map `Enabled` to adaptive thinking. `claude-sonnet-4-5-20250929` maps `Enabled` to
  budgeted extended thinking.

The stored value named `unset` is displayed as **Automatic**. Automatic does not always mean “send nothing”: a
profile may apply a verified safety default, replay-preservation control, or default reasoning effort. An explicit
effort is ignored while thinking is disabled.

VS Code renders these controls after model discovery returns the model's configuration schema. The inline reasoning
control updates when that model is selected; Manage Models shows the complete schema. A changed value is included in
the next request, not retroactively applied to a request already in flight.

Vertex routes map max output tokens into `generationConfig.maxOutputTokens`.

These controls use VS Code Stable's runtime-accepted model configuration surface and do not require the extension manifest to declare proposed APIs.

### Agents window

Agent-eligible third-party GenStudio models remain available to VS Code Agent experiences. Capability metadata and the
`genstudio.toolCallingModels` / `genstudio.disableToolCallingModels` overrides determine that eligibility; unknown models
are not marked Agent-capable by default. In VS Code 1.130 this path also requires the agent host and its default-on
`chat.agentHost.byokModels.enabled` bridge; changing either agent-host setting requires an agent-host restart.

Use **GenStudio: Configure Agent Eligibility** from the Command Palette, the Models view toolbar, or a model's context
menu. Each exact model ID has three choices:

- **Automatic (Recommended)** uses live API metadata, extension defaults—including the `claude-*` family policy—and
  otherwise keeps unknown models out of Agent mode.
- **Enable for Agent** adds an exact user override after warning that metadata cannot create upstream tool support.
- **Disable for Agent** prevents the model from appearing in Agent model pickers.

The Models tree tooltip identifies the effective source as API metadata, extension metadata, user enabled, user
disabled, or unknown. Overrides apply to the model ID across all GenStudio provider groups. The guided command does
not rewrite wildcard patterns because doing so could affect other models; edit wildcard settings directly when such a
pattern controls the selected ID. Configuration changes rebuild cached metadata and notify VS Code without refetching
the model catalog.

Use **Manage Models** to configure thinking mode, reasoning effort and output limits before opening an Agents session.
VS Code 1.130 omits these controls in the Agents window and identifies models by `vendor/model`. On that version,
keep only one GenStudio group per model ID. The newer bridge in VS Code 1.151 can preserve the group name when
available and forward the model's supported reasoning effort levels. It does not forward the full settings schema.

## Routing And Protocol Switching

Routing precedence:

1. User `genstudio.modelRoutes` pattern match.
2. Provider-owned route preferences such as the Chat Completions defaults for Kimi K2.x, `kimi-k3`, `kimi-k3.1-pro`, and DeepSeek V4.
3. Explicit GenStudio model metadata.
4. Provider-owned catalog metadata.
5. Conservative OpenAI-compatible fallback.

Transport behavior:

- OpenAI-compatible routes call `/chat/completions`.
- Anthropic routes call `/v1/messages` with `x-api-key` and `anthropic-version`.
- Vertex routes call `:streamGenerateContent` using the Vertex adapter.

Unsupported endpoint families fail with a clear provider error instead of silently falling back.

For Claude-compatible GenStudio models, use **GenStudio: Switch Model Protocol** from the Command Palette or from a model row in the GenStudio Models view. The command:

- Offers only **OpenAI Chat Completions** and **Anthropic Messages**.
- Writes an exact `{ pattern: modelId, transport }` override to global `genstudio.modelRoutes`.
- Places exact overrides before broader matching wildcards and removes duplicate exact entries.
- Drops stale `baseUrl` from UI-created exact overrides so a protocol change cannot keep an incompatible endpoint.
- Offers **Reset exact override** when an exact override exists. Reset removes only that exact entry; any matching wildcard or catalog/default route is then shown in the confirmation.

Hover over a model in **Models** to check its protocol, route source (`user`, `metadata`, `catalog`, or `heuristic`), endpoint, visibility and capabilities. The tooltip also shows whether the model and protocol are verified for replay, what reasoning is restored by default and where the token limits came from.

Use `@genstudio /models` to compare route sources and `@genstudio /doctor` to check the total number of overrides and how many target individual models.

## Thinking mode

The model can return reasoning alongside an answer or a tool call. The extension saves this information separately
from the visible chat. When you continue the conversation, it matches each reply to the saved reasoning and sends it
back in the format the model expects. The following combinations were verified on VS Code 1.151.0 Stable
with the default GenStudio endpoints.

| Model | Protocol | What the extension can replay |
| --- | --- | --- |
| `kimi-k3`, `kimi-k3.1-pro`, `deepseek-v4.1-flash-1214` | Chat Completions | `reasoning_content` for ordinary replies and tool calls |
| `glm-5.3`, `glm-5.4` | Anthropic Messages | Ordered `thinking` blocks and their signatures, when present, for ordinary replies and tool calls |

With the default GenStudio endpoints, the two GLM models above use Anthropic Messages unless you or the catalog specify a different route. To change an existing override, use **GenStudio: Switch Model Protocol**.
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
DeepSeek V4 models still default to thinking off over Anthropic Messages.

- Leave `genstudio.disableThinkingForModels` unchanged unless you need to disable thinking for a specific model.
  Adding `deepseek-v4*` yourself also disables thinking for `deepseek-v4.1-flash-1214`.
- The default replay list in [Configuration](#configuration) covers the models in the table. Adding a new pattern
  only enables replay if the extension already supports that model and protocol.
- Keep `genstudio.thinkingReplayStore` set to `"localEncrypted"` to restore matching reasoning after a reload. Use the same workspace, API key, endpoint, model, protocol, and conversation. Requests without a usable conversation identifier cannot restore reasoning from disk. Run `@genstudio /doctor` to check the active mode.
- To change how reasoning is saved or remove it for a particular model, see [Manage local reasoning history](#manage-local-reasoning-history).

### Replay fields by protocol

- Chat Completions uses `assistant.reasoning_content` for supported MiMo, DeepSeek, GLM, Kimi, and Qwen models.
  Some profiles also send a preservation setting, such as `thinking.clear_thinking: false` for GLM,
  `thinking.keep: "all"` for Kimi K2.6, or `preserve_thinking: true` for Qwen. The Kimi K3 and K3.1 Pro profiles
  omit `thinking.keep`.
- MiniMax split profiles use `reasoning_split: true` and replay `assistant.reasoning_details`.
- Anthropic Messages uses the original thinking blocks and any matching signatures. The extension restores
  ordinary replies on the two GLM models in the table. Other supported Messages profiles use tool call IDs.

## Common procedures

### Refresh model discovery and test connectivity

1. Run **GenStudio: Refresh Models**. It cancels active discovery, invalidates the active discovery cache, and retries
   every resolved GenStudio provider group in a cancellable progress notification. The last known-good model list remains
   available if that retry fails.
2. If refresh fails, choose **Manage Models** or **Open Logs** from the error notification.
3. Run `@genstudio /doctor` to check provider groups, the discovery endpoint, cache state, route overrides, the last
   sanitized error, and the thinking replay cache (mode, entry count, and size).
4. Run `@genstudio /models refresh` to refresh and inspect the resulting model, route, and capability list.
5. Run `@genstudio /test` to choose a visible model and send a minimal cancellable request through its effective route.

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

Run **GenStudio: Switch Model Protocol** from the Command Palette or a Claude-compatible model row. Choose **OpenAI Chat
Completions** or **Anthropic Messages**. The command saves an exact global route override for that model. If one already
exists, choose **Reset exact override** to remove only that entry and return to any matching wildcard, catalog route, or
provider default. See [Routing And Protocol Switching](#routing-and-protocol-switching) for precedence and endpoint
behavior.

### Manage local reasoning history

Open **GenStudio: Manage Thinking Replay Cache** from the Command Palette or use the history icon in **Models**.

- **Storage details** shows the active mode, entry count, size before encryption and retention limits.
- Clear one model or all models in the current workspace. A window without a workspace shares a separate cache with other such windows. Check the scope before confirming. Clearing applies to all accounts in that scope and leaves VS Code chats and server data intact.
- Switching to memory only changes the setting for all workspaces. The extension deletes saved reasoning in open workspaces and in others when you open them in this mode. Reloading discards in-memory reasoning. Switching back to encrypted storage starts a new cache for future replies.

After clearing, start a new chat if your model requires previous reasoning. Run `@genstudio /doctor` to see a summary
of the latest request, including replay for ordinary replies and tool calls. Check which model made the request.
A background task may have run more recently than the chat you are viewing. The summary omits message bodies
and cannot confirm how the model used the reasoning.

### Review or remove local usage records

In **GenStudio** > **Usage**, expand a model and protocol to review cache reads, writes and first-token latency.
**Cache read share** divides total tokens read from the service’s prompt cache by total input tokens across
requests with complete cache counts. **Cache coverage** shows how many requests qualified. A dash means the
data was unavailable. These figures do not measure local reasoning recovery.

Use **Export CSV** to save usage records, or **Reset** and confirm to remove them.

## Command reference

Open the Command Palette and type `GenStudio:` to find every extension command:

| Command Palette title                                     | Command ID                            | What it does                                                                                                                              |
| --------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **GenStudio: Refresh Models**                             | `genstudio.refreshModels`             | Cancels active model discovery and explicitly retries all resolved provider groups with cancellable progress.                             |
| **GenStudio: Exclude GenStudio Model from Provider List** | `genstudio.hideModel`                 | Prompts for an included model, or acts on the selected Models-tree row, and excludes that ID before models are returned to VS Code.       |
| **GenStudio: Include GenStudio Model in Provider List**   | `genstudio.showModel`                 | Prompts for an excluded model, or acts on the selected Models-tree row, and force-includes that ID even when a hidden pattern matches it. |
| **GenStudio: Reset GenStudio Provider Model Filters**     | `genstudio.showAllModels`             | Clears `hiddenModels`, `hiddenModelPatterns`, and `visibleModels`, making every discovered model provider-visible.                        |
| **GenStudio: Switch Model Protocol**                      | `genstudio.switchModelProtocol`       | Prompts for a Claude-compatible model and creates, changes, or resets its exact OpenAI/Anthropic route override.                          |
| **GenStudio: Configure Agent Eligibility**                | `genstudio.configureAgentEligibility` | Sets an exact model ID to Automatic, Enable for Agent, or Disable for Agent while preserving wildcard settings.                           |
| **GenStudio: Open GenStudio Settings**                    | `genstudio.openSettings`              | Opens VS Code Settings filtered to `genstudio.*`. It does not manage API keys.                                                            |
| **GenStudio: Add Provider Group**                         | `genstudio.addProviderGroup`          | Explains Group Name and safe naming choices, then opens VS Code's Language Models window after confirmation.                              |
| **GenStudio: Open VS Code Manage Models**                 | `genstudio.openManageModels`          | Opens VS Code's Language Models window for provider groups, secrets, model visibility, and per-model controls.                            |
| **GenStudio: Open GenStudio Logs**                        | `genstudio.openLogs`                  | Opens the `GenStudio` output channel.                                                                                                     |
| **GenStudio: Manage Thinking Replay Cache**               | `genstudio.manageThinkingReplayCache` | Check storage, change how reasoning is saved, or clear one model or all models.                                                           |
| **GenStudio: Clear Thinking Replay Cache**                | `genstudio.clearThinkingReplayCache`  | Confirm removal of local reasoning for all models in the displayed scope.                                                                 |

### Chat diagnostics

Enter these commands in VS Code Chat:

| Chat command                 | What it does                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `@genstudio /doctor`         | Shows VS Code version, model discovery and route diagnostics, recent errors, local reasoning storage and the latest replay summary.      |
| `@genstudio /models`         | Lists up to 50 cached models with provider group, effective transport, route source, tools, image input, and input/output token budgets. |
| `@genstudio /models refresh` | Refreshes model discovery before producing the same model report.                                                                        |
| `@genstudio /test`           | Prompts for a visible model when needed and sends a minimal cancellable health request through its effective route.                      |

Use `@genstudio` for diagnostics. For general chat, select a model in the picker.

## Stable API Policy

The Marketplace manifest declares no `enabledApiProposals` and contains no proposed-API launch flags.

The provider uses stable VS Code contribution points plus a small, audited stable-gray surface that is accepted by current VS Code Stable builds:

- `isBYOK` exports Agent-eligible GenStudio models to the Agents-window bridge.
- `isUserSelectable` keeps eligible GenStudio models visible in the picker.
- `configurationSchema` exposes the complete controls in Manage Models and the reasoning-effort control inline.
- Runtime request options `configuration` / `modelConfiguration` carry selected model controls back to the provider.

These fields are centralized in `src/grayLanguageModelMetadata.ts` and covered by `npm run validate:stable-gray`.
The guard also checks model identity and reasoning effort support in the Agents window bridge when a local VS Code source checkout is available. Revalidate this surface on every VS Code Stable update.

This extension intentionally avoids hard proposal-gated surfaces:

- Copilot private commands or extension IDs
- `chatParticipantAdditions`
- `defaultChatParticipant`
- `languageModelProxy`
- `targetChatSessionType`
- `requiresAuthorization`
- `isDefault`
- `editTools`

A guarded runtime detector for `LanguageModelThinkingPart` remains for development/custom hosts, but replay correctness and HTTP 400 mitigation do not depend on proposed APIs.

## Troubleshooting

### Upgrade From An Older Version

VS Code may leave older extension version folders on disk, but it scans installed extensions by identifier and loads the latest valid version. Old proposed API files or old source files should not affect this release because the VSIX packages only compiled runtime files from `out/`.

Persistent VS Code state can still affect upgraded installs:

- GenStudio credentials are read only from VS Code provider groups. Add GenStudio through **Manage Models** if no group
  exists after upgrading from a release that used extension-managed credentials.
- Current base URLs, `genstudio.modelDiscoveryUrl`, and `genstudio.modelRoutes` remain effective. User-supplied route and discovery overrides are not rewritten.
- Already-open windows may keep the old extension host running until reload.

After upgrading, run:

```text
@genstudio /doctor
@genstudio /models refresh
```

If the diagnostics show an unexpected endpoint or route, check both `genstudio.*` and `infiniai.*` in your user and workspace settings. To restore the default, remove the override under both names and reload the window.

### API Key Or Provider Group Needs Attention

1. Run **GenStudio: Open VS Code Manage Models**.
2. Open the GenStudio provider-group action menu and select **Update API Key** to replace the secret.
3. Run **GenStudio: Refresh Models**, then `@genstudio /test`.
4. If the group itself is no longer usable, select **Delete**, confirm, and create it again through **Add Models** >
   **GenStudio**.

Do not look for the key in **GenStudio: Open GenStudio Settings** or `settings.json`; VS Code owns provider-group
credentials. See [API key management](#api-key-management) for every supported operation.

### No Models Appear

Check these in order:

1. Run **GenStudio: Add Provider Group** if no GenStudio group exists. For an existing group, run **GenStudio: Open VS
   Code Manage Models** and use **Update API Key** if its credential may be stale.
2. Run **GenStudio: Refresh Models**. The operation is cancellable and a failure includes direct **Manage Models** and
   **Open Logs** remedies.
3. Run `@genstudio /doctor` and verify the provider-group count, discovery endpoint, cache state, and last error.
4. Clear `genstudio.modelDiscoveryUrl` unless you intentionally use a custom discovery endpoint.
5. Run **GenStudio: Reset GenStudio Provider Model Filters**, then check model visibility in VS Code's Language Models
   window. These are [independent visibility layers](#include-exclude-or-restore-models).
6. Run **GenStudio: Open GenStudio Logs** for the sanitized discovery error. Reload the window only if the provider group
   itself does not re-resolve.

### Requests Fail For Anthropic Or Vertex Routes

Route overrides are exact product behavior. If a route is forced to `anthropic`, the extension sends `/v1/messages`; if it is forced to `vertex`, the extension sends `:streamGenerateContent`. Make sure the configured `baseUrl` matches the selected transport.

For a quick isolation test, remove the matching item from `genstudio.modelRoutes` and let the extension fall back to model metadata or the OpenAI-compatible route.

### Logs Need To Be Shared

Use the `GenStudio` output channel, but redact before sharing. Logs are designed to avoid API keys, prompts, tool results, image data, auth headers, and full response bodies. Still review them for organization-specific endpoint names or model IDs.

## Contributing

Issues and pull requests are welcome:

- [GitHub Issues](https://github.com/drewzhao/infini-ai-copilot/issues)

See [CONTRIBUTE.md](CONTRIBUTE.md) for architecture and release guardrails.

## License

[MIT License](LICENSE)
