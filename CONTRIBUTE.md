# Contributing Guide

This extension targets VS Code `^1.130.0` and uses stable VS Code APIs only. Do not add Copilot private APIs, proposed API shims, or standalone Copilot Chat extension dependencies.

## Development Setup

Use Node.js 24 and npm to build and test the extension.

```bash
npm ci
npm run lint
npx prettier --check .
npm run compile
npm test
npm run test:replay
npm run build
```

Do not add `pnpm-lock.yaml`, `yarn.lock`, or generated proposed API files.

Use the standalone scripts in `scripts/` only with synthetic projects. Keep raw captures out of source control and shared reports.

- `capture-proxy.mjs`: a local logging proxy. Point `genstudio.baseUrl` at it to capture exact upstream request bodies.
- `replay-capture.mjs`: replays a captured request standalone, with `--times` backend-coverage sampling and
  `--bisect` minimal-failing-subset reduction.

## Architecture

Primary runtime surfaces:

- `src/extension.ts`: activation, command registration, provider registration, logging, and invalidation wiring.
- `src/provider.ts`: VS Code `LanguageModelChatProvider`, model registry cache, request dispatch, diagnostics helpers, cancellation propagation, and retry integration.
- `src/modelPolicy.ts` and `src/modelCapabilities.ts` resolve discovered capabilities, token budgets, protocol defaults and user overrides. Keep the picker, request path and diagnostics consistent.
- `config/model-profiles.json` holds public runtime defaults for exact model IDs. Include only approved limits, tool protocols, preferences and replay settings. Use fictional IDs for examples of unlisted deployments. Keep service snapshots, credentials, test results and captured payloads out of changes.
- Run `npm run catalog:sync` and commit the generated TypeScript with profile changes. The offline `npm run catalog:check` verifies both generated catalogs and runs before compilation.
- `src/windowReplay.ts` selects the Copilot profile cache or the workspace cache. `src/replayIdentity.ts`, `src/replayFingerprint.ts`, `src/replayEncryption.ts` and `src/thinkingReplayStore.ts` bind reasoning to the matching conversation and protect persisted records.
- `src/agentEligibility.ts`: pure exact-ID Agent eligibility override handling used by the Models view.
- `src/grayLanguageModelMetadata.ts`: centralized Stable-runtime metadata bridge for picker controls and Agents/BYOK.
- `src/diagnostics.ts` renders a read-only report from local state. `src/streamDiagnostics.ts` observes the incoming stream, `src/requestDiagnostics.ts` tracks attempts and delivery, and `src/requestReport.ts` formats the selected record.
- `src/diagnosticArchive.ts` persists a bounded allowlist of failure metadata with its own key. Keep the archive separate from reasoning history and test redaction, reload and clearing together.
- For every Anthropic Messages model, compare the final outgoing request in `src/anthropic/cacheDiagnostics.ts`. Only scoped fingerprints, timestamps and message counts belong in the encrypted comparison file. Never include fingerprints in a report. A zero read with a stable prefix cannot identify a provider or prove eviction. Only Claude gets the five-minute expiry hint.
- `src/testConnection.ts` confirms and tests the selected model through its configured protocol and provider group. `src/toolProbe.ts` simulates a tool round trip.
- `src/route.ts` resolves the protocol and endpoint for each model. `src/providerProfile.ts` derives service URLs and `src/deployments.ts` manages additional accounts and their route preferences.
- `src/sse.ts`: shared cancellation-aware SSE reader.
- `src/openai`, `src/responses`, `src/anthropic` and `src/vertex` convert messages and process streamed responses.

The extension provides six ways to work with GenStudio in VS Code.

1. The GenStudio language model provider registered under the existing vendor ID `infiniai` to preserve VS Code provider groups and their stored credentials.
2. **GenStudio: Show Diagnostics**, **GenStudio: Copy Diagnostic Report** and **GenStudio: Test Model Connection** in the Command Palette and Models view.
3. A GenStudio Models tree for discovery status, provider visibility, Agent eligibility, and route controls.
4. A local usage dashboard with token-weighted prompt cache metrics, CSV export and confirmed reset.
5. **GenStudio: Manage Thinking Replay Cache** for storage details, storage mode and scoped cleanup.
6. **GenStudio: Manage Deployments and Accounts** for adding gateways, replacing keys and removing deployments.

Keep diagnostics offline. Use cached discovery results for the report. Ask for confirmation before each connection
test, including tests from the model context menu. Keep the selected provider group, protocol and credentials
together. The basic test sends a fixed prompt without tools. The separate tool test may send two billable
requests using a synthetic tool and a random result. Never execute a real tool or send user files or chat
history in either test.

## Stable API Guardrails

Do not add or reintroduce:

- `enabledApiProposals`
- `src/vscode.proposed.*.d.ts`
- `.vscode/launch.json` proposed API flags
- `github.copilot-chat` as an extension dependency
- Copilot private commands, extension IDs, or RPC channels
- `chatParticipantAdditions`
- `defaultChatParticipant`
- `languageModelProxy`
- `targetChatSessionType`
- `requiresAuthorization`
- `isDefault`
- `editTools`

Use the stable APIs exposed by the installed VS Code engine target:

- `vscode.lm.registerLanguageModelChatProvider`
- `vscode.workspace.registerTextDocumentContentProvider`
- `vscode.window.createOutputChannel(..., { log: true })`
- `vscode.SecretStorage`
- `vscode.CancellationToken` / `vscode.CancellationError`

The extension centralizes the audited, Stable-runtime-accepted `isBYOK`, `isUserSelectable`, `statusIcon`,
`configurationSchema`, and `modelConfiguration` surfaces in `src/grayLanguageModelMetadata.ts`. Do not write these
fields elsewhere, declare a proposal for them, or assume they are part of the public stable declaration. The optional
`LanguageModelThinkingPart` constructor is runtime-detected without a manifest proposal and is not required for replay
correctness. Run `npm run validate:stable-gray` after any related change.

## Routing Rules

1. Check explicit rules first. Default groups use the first matching `genstudio.modelRoutes` rule in User Settings.
   Additional deployments use only their own exact model overrides.
2. Otherwise, try the applicable built-in preference, then model API metadata, then endpoint and model family hints.
   The fallback is Chat Completions.
3. For automatic selection, check the candidate against the protocols advertised by the deployment.
   Prefer a listed protocol with tool support when the candidate is missing. Keep explicit user choices intact.

The gateway root supplies these operation paths.

| Transport | Path |
| --- | --- |
| `openai` | `/v1/chat/completions` |
| `responses` | `/v1/responses` |
| `anthropic` | `/v1/messages` |
| `vertex` | `/v1beta/models/{model}:streamGenerateContent?alt=sse` on GenStudio Cloud |

Private Gemini deployments use the configured API base followed by `/models/{model}:streamGenerateContent?alt=sse`.

If a model family requires an unimplemented endpoint shape, fail with a clear provider error. Do not silently coerce it into another protocol.

## Logging Rules

Use the shared log helpers from `src/utils.ts`. Logs must not include:

- API keys
- auth headers
- prompts
- reasoning, signatures, tool arguments or buffered text
- tool results
- image data URLs
- full request or response bodies

Prefer structured operational details: request id, model id, transport, endpoint host/path, HTTP status, retry attempt, elapsed time, streamed bytes, and finish reason.

## Cancellation And Retry Rules

All provider network calls must accept a VS Code `CancellationToken` and pass it through an `AbortController`.

Allow transport retries only for these failures.

- network failures before streaming starts
- HTTP `408`, `429`, `500`, `502`, `503`, `504`

Stop transport retries once streaming starts. Respect `Retry-After` when present. Count each attempt against `max_attempts`.

For Gemini, `src/vertex/retry.ts` separately permits one regeneration when a complete `STOP` response lacks the
first required tool signature. The default policy requires that no output has reached Copilot. Only the opt-in
`matchPrefix` policy may accept previously displayed text, and the replacement must reproduce it exactly.
Never retry a missing signature after a tool handoff attempt, uncertain delivery, cancellation or during
long decode. Never move a signature between parts or save a failed reply for replay.

## Tests

Add or update tests when changing:

- retry behavior
- model discovery cache keys, TTL, dedupe, or invalidation
- route resolution
- SSE parsing or stream finalization
- provider-specific message conversion
- diagnostic redaction and latest-request reporting
- connection test confirmation, group selection, protocol and cancellation
- cancellation behavior
- Agent eligibility precedence, exact/wildcard overrides, or capability provenance

Useful focused commands:

```bash
npm test -- --grep "retry|executeWithRetry"
npm test -- --grep "model discovery|cache|invalidation"
npm test -- --grep "cancellation|AbortController"
npm test -- --grep "SSE|tool call|flush"
npm test -- --grep "routing|OpenAI|Responses|Anthropic|Vertex"
npm test -- --grep "diagnostics|connection|models"
```

### Reasoning replay acceptance

Use Node 24 and npm. Follow the [replay runbook](test/replay/README.md) for isolation, version selection and report interpretation.

```bash
npm run test:replay
npm run test:replay:integration
npm run test:replay:cache -- --runs 1
npm run test:replay:genstudio
```

These commands use fixtures or print a plan. The cache benchmark compares tool ordering, changed tool sets and restored history. Keep missing usage counters separate from zero. Compute read share from summed cache reads and summed total input over the same measured requests.

- `npm run test:replay:stable` launches isolated VS Code windows. Exercise the supported minimum, last qualified Stable and current Stable. Treat Insiders as an early warning. Record any missing host or registry checks.
- With explicit authorization, add `-- --live` to the GenStudio or cache command for billable calls. Use `--observe --model ID` with `--live` for manual Agent acceptance. Confirm **Session Target** in the observer. Use **Copilot** for the baseline and record **Local** comparisons separately. Check the `harness` field with `npm run test:replay:report -- FILE`.
- Before enabling a replay profile, check both ordinary and tool turns on the actual wire after restarting. Confirm that new conversations remain isolated. The baseline covers Chat Completions for `kimi-k3`, `kimi-k3.1-pro` and `deepseek-v4.1-flash-1214`, plus Messages for `glm-5.3` and `glm-5.4`.
- Treat the host conversation identifier as optional. Skip ambiguous matches. Check edits, branches, compaction, canceled streams, concurrent windows and in-flight writes during cleanup. A wrong-context replay blocks release.
- Keep diagnostic reports free of request bodies, reasoning, signatures, credentials and raw session identifiers. The latest request may belong to another chat or a background task.

## Release Checklist

Before publishing:

1. Match the version in `package.json` and `package-lock.json` to the dated `CHANGELOG.md` entry. Review both README files and the localized Marketplace descriptions.
2. Run the full npm verification sequence.
3. Run `npm run validate:stable-gray` against the target VS Code Stable installation and source checkout. Record [replay acceptance](#reasoning-replay-acceptance) separately for each required Stable version.
4. Build the VSIX with `npm run build`.
5. Inspect the files in the packaged VSIX and record its checksum. Check that README links resolve on the `infini-ai-copilot` branch before publishing.

```bash
release_version=$(node -p 'require("./package.json").version')
unzip -Z1 "genstudio-copilot-${release_version}.vsix"
shasum -a 256 "genstudio-copilot-${release_version}.vsix"
```

6. Keep the previous VSIX archived for rollback.
7. Publish rollback fixes as a new patch release. Do not assume an older Marketplace version can be republished.
