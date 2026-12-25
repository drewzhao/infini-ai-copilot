import { randomUUID } from "crypto";
import { copilotTitlePurpose, CopilotTitleBuffer } from "./copilotTitle";
import { copilotUsage, measuredInput } from "./copilotUsage";
import { PRACTICAL_MAX_OUTPUT_TOKENS, QWEN4_MAX_CONTEXT } from "./tokenBudget";
import { QwenToolTokens } from "./qwenToolTokens";
import { QwenPromptBudget } from "./qwenPromptBudget";
import type { TokenUsage } from "./usageMetrics";
import { BridgeRetries, RepeatedBridgeFailure } from "./bridgeRetries";
import { canonicalResponsesMessage } from "./responses/codec";
import { defaultProfile, isCloudProfile, type ProviderProfile } from "./providerProfile";
import { sameDeployment, type Deployments } from "./deployments";
import { responsesReplay } from "./responsesReplay";
import { buildResponsesRequest, processResponsesStream, ResponsesOutputLimitError } from "./responses/responsesApi";
import { getGenStudioConfiguration } from "./brandConfiguration";
import { ReplayDiagnostics, replaySnapshot, type ReplaySnapshot } from "./replayDiagnostics";
import * as vscode from "vscode";
import {
	CancellationToken,
	LanguageModelChatInformation,
	LanguageModelChatProvider,
	LanguageModelChatRequestMessage,
	ProvideLanguageModelChatResponseOptions,
	Progress,
} from "vscode";

import { AnthropicApi, groupToolResults } from "./anthropic/anthropicApi";
import { preparePromptCaching } from "./anthropic/promptCaching";
import { cacheRead, describeCacheRequest, MessagesCacheTracker } from "./anthropic/cacheDiagnostics";
import type {
	AnthropicContentBlock,
	AnthropicMessage,
	AnthropicRequestBody,
	AnthropicThinkingBlock,
	AnthropicToolUseBlock,
} from "./anthropic/anthropicTypes";
import { enrichModelForDeployment, inferModelFamily } from "./catalogMetadata";
import { categorizeError, surfaceActionableError, type ErrorCategory } from "./errorActions";
import { makeUserSelectableLanguageModelInfo } from "./grayLanguageModelMetadata";
import {
	formatGenStudioModelType,
	resolveGenStudioModelVersion,
	selectGenStudioChatModels,
	type NormalizedGenStudioModelsResponse,
} from "./modelDiscovery";
import {
	appendModelConfigurationSummaryToTooltip,
	applyChatCompletionsOutputBudget,
	buildGenStudioModelConfigurationSchema,
	resolveGenStudioModelConfiguration,
} from "./modelConfiguration";
import { OpenaiApi } from "./openai/openaiApi";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { prepareTokenCount } from "./provideToken";
import { hasThinkingPartApi } from "./proposedApi";
import type { LegacyThinking } from "./legacyThinking";
import {
	recommendedThinking,
	resolveModelPolicy,
	resolveReplayControls,
	type ResolvedModelPolicy,
} from "./modelPolicy";
import { applyReasoningRequestControls, buildReplayPreservationRequestControls } from "./reasoningRequest";
import { applyAnthropicThinkingReplay, applyThinkingReplay, decideThinkingReplayRequest } from "./thinkingReplay";
import { localTranscript, prepareLocalBinding } from "./localCompaction";
import { prepareCompactionBinding, prepareMessagesBinding } from "./copilotCompaction";
import { openAIReplayPrefix } from "./replayFingerprint";
import { anthropicReplayPrefix } from "./anthropicReplay";
import { windowReplay } from "./windowReplay";
import { isStoredReplayCarrier } from "./thinkingReplayStore";
import {
	countModelRouteOverrides,
	resolveModelRoute,
	endpointKindForTransport,
	parseModelRouteConfigs,
	type ProtocolSwitchTransport,
} from "./route";
import { InputStatus } from "./statusBar";
import { getVisibleGenStudioTestModels } from "./testModelSelection";

import {
	getEffectiveDisableThinkingPatterns,
	isThinkingExplicitlyDisabled,
	getThinkingRoundTripPatterns,
	getThinkingReplayStoreMode,
} from "./thinkingMode";
import { shouldCaptureDisabledThinkingObservation } from "./thinkingPolicy";
import { GenStudioModelInfo, ModelRoute, ModelRouteConfig } from "./types";
import {
	cancellableDelay,
	createRetryConfig,
	executeWithRetry,
	fetchModels,
	fetchWithCancellation,
	fetchWithCancellationAndTimeout,
	formatGatewayTraceContext,
	isToolResultPart,
	HttpError,
	GenStudioLogger,
	logDebug,
	logError,
	logInfo,
	logWarn,
	readHttpErrorResponse,
	sanitizeForLog,
	StreamParseError,
} from "./utils";
import { runToolProbe } from "./toolProbe";
import { observeSse, stopSse } from "./sse";
import { diagnosticModel, RequestHistory, RequestRun, type RequestSummary } from "./requestDiagnostics";
import { copyDiagnosticReport, showRecoveryError, formatThinkingDiagnostic } from "./requestReport";
import type { DiagnosticArchive } from "./diagnosticArchive";
import { VertexOutputGate } from "./vertex/outputGate";
import { GeminiSignatureError, VertexApi } from "./vertex/vertexApi";
import { nativeReplay } from "./nativeReplay";
import { isGenStudioCloudRoute } from "./verifiedReplay";
import { RejectedEmptySignatures, signatureRetryDecision, retryWithoutEmptyTextSignatures } from "./vertex/retry";
import { GeminiHistorySignatureError, vertexCodec, vertexContents } from "./vertex/codec";
import {
	GEMINI_STREAM_LIMIT,
	isNativeGeminiModel,
	supportsVertexLongDecode,
	vertexAutomaticEffort,
} from "./vertex/vertexOptions";
import type { LongDecode } from "./vertex/stream";
import {
	type ToolCallingCapabilityConfig,
	type ToolCallingCapabilitySource,
	DEFAULT_TOOL_CALLING_MODEL_PATTERNS,
	VERIFIED_IMAGE_INPUT_MODEL_PATTERNS,
} from "./modelCapabilities";
import { isModelHidden } from "./modelVisibility";
import { hasProviderConfiguration, readProviderApiKey } from "./providerConfiguration";

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_CACHE_TTL_MS = 300000;
const DISCOVERY_FAILURE_BACKOFF_BASE_MS = 15000;
const DISCOVERY_FAILURE_BACKOFF_MAX_MS = 120000;
const DISCOVERY_PROTOCOL_BACKOFF_MS = 300000;

interface ModelCacheEntry {
	key: string;
	models: GenStudioModelInfo[];
	infos: LanguageModelChatInformation[];
	policies: Map<string, ResolvedModelPolicy>;
	rawModels: GenStudioModelInfo[];
	discoveryStats: ModelDiscoveryStats;
	fetchedAt: number;
	signature: string;
}

interface ModelDiscoveryOperation {
	readonly promise: Promise<ModelCacheEntry>;
	readonly cancellation: vscode.CancellationTokenSource;
}

interface ModelDiscoveryFailure {
	readonly error: Error;
	readonly category: ErrorCategory;
	readonly failedAt: number;
	readonly retryAt: number;
	readonly failureCount: number;
}

interface ProviderGroupState {
	readonly profile?: ProviderProfile;
	readonly name: string;
	readonly apiKey: string;
	readonly cacheKey: string;
}

type ModelCredentialBinding = ProviderGroupState & { readonly modelId?: string };

interface ModelDiscoveryStats {
	rawModelCount: number;
	chatModelCount: number;
	nonChatModelCount: number;
	unknownModelTypeCount: number;
	malformedModelCount: number;
	duplicateModelCount: number;
	liveOutputLimitCount: number;
}

interface DiagnosticSnapshot {
	readonly requests?: ReturnType<RequestHistory["snapshot"]>;
	readonly latestReplay?: ReplaySnapshot;
	readonly lastHistoryReplay?: ReplaySnapshot;
	readonly stale: boolean;
	vscodeVersion: string;
	providerGroupCount: number;
	modelCount: number;
	discoveryStats?: ModelDiscoveryStats;
	routeConfigCount: number;
	exactModelRouteOverrideCount: number;
	cacheAgeMs?: number;
	modelDiscoveryUrl: string;
	lastError?: string;
	groups: readonly ProviderGroupDiagnostic[];
}

export interface ProviderGroupDiagnostic {
	readonly managed?: boolean;
	readonly name: string;
	readonly modelCount: number;
	readonly cacheAgeMs?: number;
	readonly lastError?: string;
	readonly retryAt?: number;
}

export interface GenStudioModelDescription {
	/** Opaque handle for this discovery snapshot. Never expose a credential-derived cache key. */
	readonly connectionId: string;
	supportedTransports?: readonly ModelRoute["transport"][];
	deploymentId?: string;
	deploymentRoutes?: ProviderProfile["routes"];
	id: string;
	group: string;
	transport: ModelRoute["transport"];
	endpointKind: ModelRoute["endpointKind"];
	routeSource: ModelRoute["source"];
	policyDetail?: string;
	defaultTransport: ModelRoute["transport"];
	defaultEndpointKind: ModelRoute["endpointKind"];
	defaultRouteSource: ModelRoute["source"];
	toolCalling: boolean;
	toolCallingSource: ToolCallingCapabilitySource;
	warnOnChatTools?: boolean;
	imageInput: boolean | undefined;
	maxInputTokens: number;
	maxOutputTokens: number;
}

function summarizeThinkingMessages(messages: readonly OpenAIChatMessage[]): {
	assistantToolCallCount: number;
	assistantReasoningCount: number;
	assistantToolCallMissingReasoningCount: number;
} {
	let assistantToolCallCount = 0;
	let assistantReasoningCount = 0;
	let assistantToolCallMissingReasoningCount = 0;
	for (const message of messages) {
		if (message.role !== "assistant") {
			continue;
		}
		const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
		const hasReasoning = typeof message.reasoning_content === "string" && message.reasoning_content.length > 0;
		if (hasToolCalls) {
			assistantToolCallCount++;
		}
		if (hasReasoning) {
			assistantReasoningCount++;
		}
		if (hasToolCalls && !hasReasoning) {
			assistantToolCallMissingReasoningCount++;
		}
	}
	return { assistantToolCallCount, assistantReasoningCount, assistantToolCallMissingReasoningCount };
}

/**
 * The provider's real output ceiling for user configuration limits. The
 * advertised `model.maxOutputTokens` is capped to a practical default, so
 * explicit per-model configuration reads the raw catalog limit instead.
 */
function resolveProviderMaxOutputTokens(
	genStudioModel: GenStudioModelInfo | undefined,
	advertisedMaxOutputTokens: number
): number {
	return genStudioModel?.max_output_length ?? genStudioModel?.max_tokens ?? advertisedMaxOutputTokens;
}

/**
 * Compact per-message structural summary for diagnosing upstream request
 * rejections: role, content length, reasoning length, tool-call count, and
 * tool_call_id linkage. Never includes message text.
 */
function summarizeOpenAIRequestShapeForLog(messages: readonly OpenAIChatMessage[]): string {
	return messages
		.map((message) => {
			const contentChars =
				typeof message.content === "string"
					? message.content.length
					: Array.isArray(message.content)
						? JSON.stringify(message.content).length
						: -1;
			const reasoning = typeof message.reasoning_content === "string" ? `+rc${message.reasoning_content.length}` : "";
			const toolCalls = message.tool_calls && message.tool_calls.length > 0 ? `+tc${message.tool_calls.length}` : "";
			const toolCallId = message.tool_call_id !== undefined ? "@result" : "";
			return `${message.role}:${contentChars}${reasoning}${toolCalls}${toolCallId}`;
		})
		.join(" ");
}

function isAnthropicContentBlockArray(content: AnthropicMessage["content"]): content is AnthropicContentBlock[] {
	return Array.isArray(content);
}

function isAnthropicToolUseBlock(block: AnthropicContentBlock): block is AnthropicToolUseBlock {
	return block.type === "tool_use";
}

function isAnthropicThinkingBlock(block: AnthropicContentBlock): block is AnthropicThinkingBlock {
	return block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0;
}

function summarizeAnthropicThinkingMessages(messages: readonly AnthropicMessage[]): {
	assistantToolCallCount: number;
	assistantReasoningCount: number;
	assistantToolCallMissingReasoningCount: number;
} {
	let assistantToolCallCount = 0;
	let assistantReasoningCount = 0;
	let assistantToolCallMissingReasoningCount = 0;
	for (const message of messages) {
		if (message.role !== "assistant" || !isAnthropicContentBlockArray(message.content)) {
			continue;
		}
		const hasToolCalls = message.content.some(isAnthropicToolUseBlock);
		const hasReasoning = message.content.some(isAnthropicThinkingBlock);
		if (hasToolCalls) {
			assistantToolCallCount++;
		}
		if (hasReasoning) {
			assistantReasoningCount++;
		}
		if (hasToolCalls && !hasReasoning) {
			assistantToolCallMissingReasoningCount++;
		}
	}
	return { assistantToolCallCount, assistantReasoningCount, assistantToolCallMissingReasoningCount };
}

function hashString(value: string): string {
	let hash = 2166136261;
	for (let i = 0; i < value.length; i++) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16);
}

function removeReasoningOptions(body: Record<string, unknown>) {
	for (const key of [
		"enable_thinking",
		"thinking",
		"reasoning_effort",
		"reasoning",
		"preserve_thinking",
		"thinking_budget",
	])
		delete body[key];
	const config = body.output_config;
	if (config && typeof config === "object") {
		delete (config as Record<string, unknown>).effort;
		if (!Object.keys(config).length) delete body.output_config;
	}
}

function normalizeBaseUrl(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, "");
}

function safeEndpointLabel(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.host}${parsed.pathname}`;
	} catch {
		return sanitizeForLog(url, 160);
	}
}

function requestBodyHasDisabledThinking(body: Record<string, unknown>): boolean {
	if (body.enable_thinking === false) {
		return true;
	}
	const thinking = body.thinking;
	return (
		typeof thinking === "object" &&
		thinking !== null &&
		!Array.isArray(thinking) &&
		(thinking as Record<string, unknown>).type === "disabled"
	);
}

export interface ChatUsageEvent {
	readonly modelId: string;
	readonly transport: string;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cachedTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly ttftMs?: number;
	readonly timestamp: number;
}

/**
 * VS Code Chat provider backed by GenStudio Inference Providers.
 */
export class GenStudioChatModelProvider implements LanguageModelChatProvider, vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this._onDidChange.event;

	private readonly _onDidConsumeUsage = new vscode.EventEmitter<ChatUsageEvent>();
	readonly onDidConsumeUsage = this._onDidConsumeUsage.event;

	private _lastRequestTime: number | null = null;
	private readonly replayStatus = new ReplayDiagnostics();
	private readonly rejectedEmptySignatures = new RejectedEmptySignatures();
	private readonly requests = new RequestHistory();
	private readonly qwenPromptBudget = new QwenPromptBudget();
	private readonly bridgeRetries = new BridgeRetries();
	private readonly bridgeCalls = new WeakMap<RequestRun, { group: string; key?: string }>();
	private messagesCache = new MessagesCacheTracker();
	resetCacheComparison() {
		this.messagesCache = new MessagesCacheTracker();
	}
	getRecentRequests() {
		return this.requests.snapshot();
	}
	async getRequestHistory() {
		return this.requests.snapshot(await this.archive?.load());
	}
	async clearDiagnosticHistory() {
		this.requests.clear();
		this.qwenPromptBudget.clear();
		this.resetCacheComparison();
		await this.archive?.clear();
	}
	copyDiagnosticReport(report: RequestSummary) {
		return copyDiagnosticReport(report, this.extensionVersion);
	}
	recordRequest(report: RequestSummary) {
		report.extensionVersion = this.extensionVersion;
		report.vscodeVersion = vscode.version;
		this.requests.add(report);
		if (report.outcome === "failed" || report.outcome === "incomplete") {
			void this.archive?.add(report).catch(() => logWarn(this.output, "Could not save the diagnostic report."));
		}
		const log =
			report.outcome === "failed"
				? logError
				: report.outcome === "incomplete" || report.context?.nearInputLimit
					? logWarn
					: logInfo;
		log(this.output, "Request finished " + JSON.stringify(report));
	}
	private readonly displayedStale = new WeakSet<ModelCacheEntry>();
	private readonly _cacheByKey = new Map<string, ModelCacheEntry>();
	private readonly _lastGoodCacheByKey = new Map<string, ModelCacheEntry>();
	private readonly _modelDiscoveryOperations = new Map<string, ModelDiscoveryOperation>();
	private readonly _modelDiscoveryFailures = new Map<string, ModelDiscoveryFailure>();
	private readonly _modelDiscoveryRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly inputStatus: InputStatus;
	private readonly qwenToolTokens = new QwenToolTokens();
	private readonly _modelCredentials = new WeakMap<LanguageModelChatInformation, ModelCredentialBinding>();
	private readonly _providerGroups = new Map<string, ProviderGroupState>();
	private readonly _connectionIds = new WeakMap<ModelCacheEntry, string>();
	private readonly _resolvedCacheKeysByBase = new Map<string, Map<string, string>>();
	private _cacheGeneration = 0;

	constructor(
		private readonly userAgent: string,
		statusBarItem: vscode.StatusBarItem,
		private readonly output: GenStudioLogger,
		private readonly deployments?: Deployments,
		private readonly extensionVersion = "unknown",
		private readonly archive?: DiagnosticArchive,
		private readonly legacyThinking?: LegacyThinking,
		private readonly workspaceStorage?: string
	) {
		this.inputStatus = new InputStatus(statusBarItem);
	}

	private defaultProfile() {
		return defaultProfile(getGenStudioConfiguration(vscode.workspace));
	}
	get dashboardUrl() {
		return this.defaultProfile().dashboard;
	}
	invalidateDeployments() {
		this._providerGroups.clear();
		this._resolvedCacheKeysByBase.clear();
		this.refreshModels();
	}

	dispose(): void {
		this.cancelAllModelDiscoveries();
		this.rejectedEmptySignatures.clear();
		this.bridgeRetries.clear();
		this.qwenPromptBudget.clear();
		this._onDidChange.dispose();
		this._onDidConsumeUsage.dispose();
	}

	getProviderGroupDiagnostics(categoriesOnly = false): readonly ProviderGroupDiagnostic[] {
		return [...this._providerGroups.values()]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((group) => {
				const cache = this._lastGoodCacheByKey.get(group.cacheKey);
				const failure = this._modelDiscoveryFailures.get(group.cacheKey);
				return {
					name: group.name,
					...(group.profile ? { managed: true } : {}),
					modelCount: cache?.infos.length ?? 0,
					cacheAgeMs: cache ? Date.now() - cache.fetchedAt : undefined,
					lastError: categoriesOnly ? failure?.category : failure?.error.message,
					retryAt: failure && Number.isFinite(failure.retryAt) ? failure.retryAt : undefined,
				};
			});
	}

	refreshModels(): void {
		this.bridgeRetries.clear();
		this.cancelAllModelDiscoveries();
		this._cacheByKey.clear();
		this._lastGoodCacheByKey.clear();
		this._modelDiscoveryFailures.clear();
		const groups = [...this._providerGroups.values()];
		this._providerGroups.clear();
		for (const group of groups) {
			const next = { ...group, cacheKey: this.resolveCacheKey(group.apiKey, group.profile) };
			this._providerGroups.set(next.cacheKey, next);
		}
		this._cacheGeneration++;
		this._onDidChange.fire();
	}

	notifyModelVisibilityChanged(): void {
		this._onDidChange.fire();
	}

	rebuildCachedModelMetadata(): void {
		this.cancelAllModelDiscoveries();
		this._modelDiscoveryFailures.clear();
		const previousGroups = [...this._providerGroups.values()];
		const previousCaches = new Map(this._lastGoodCacheByKey);
		const rebuiltByKey = new Map<string, ModelCacheEntry>();
		this._cacheByKey.clear();
		this._lastGoodCacheByKey.clear();
		this._providerGroups.clear();
		for (const group of previousGroups) {
			const nextKey = this.resolveCacheKey(group.apiKey, group.profile);
			const existing = rebuiltByKey.get(nextKey);
			const previous = previousCaches.get(group.cacheKey);
			const rebuilt = existing ?? (previous ? this.rebuildCacheEntry(previous, nextKey, group.profile) : undefined);
			if (rebuilt) {
				rebuiltByKey.set(nextKey, rebuilt);
				this._cacheByKey.set(nextKey, rebuilt);
				this._lastGoodCacheByKey.set(nextKey, rebuilt);
			}
			this._providerGroups.set(nextKey, { ...group, cacheKey: nextKey });
		}
		this._cacheGeneration++;
		this._onDidChange.fire();
	}

	async provideLanguageModelChatInformation(
		options: vscode.PrepareLanguageModelChatModelOptions,
		_token: CancellationToken
	): Promise<LanguageModelChatInformation[]> {
		const apiKey = readProviderApiKey(options);
		if (!apiKey) {
			// VS Code resolves every configurable vendor once without configuration
			// before resolving each configured group. Start a fresh credential view
			// without touching discovery caches or in-flight work: the configured
			// calls arrive over later extension-host RPCs.
			if (!hasProviderConfiguration(options)) {
				this._providerGroups.clear();
				const result: LanguageModelChatInformation[] = [];
				for (const { profile, apiKey: credential } of (await this.deployments?.list()) ?? []) {
					try {
						result.push(...this.discoverGroup(credential, profile));
					} catch {
						logWarn(this.output, "An additional deployment is unavailable. See GenStudio diagnostics.");
					}
				}
				return result;
			}
			throw new Error(
				"GenStudio provider group has no API key. Remove the incomplete group or add it again in Manage Models."
			);
		}
		return this.discoverGroup(apiKey);
	}

	private discoverGroup(apiKey: string, profile?: ProviderProfile) {
		const key = this.resolveCacheKey(apiKey, profile);
		const group = this.registerProviderCredential(apiKey, key, profile);
		const cached = this._cacheByKey.get(key);
		if (cached && this.isCacheFresh(cached)) {
			const visible = this.filterHiddenModels(cached.infos);
			if (this.legacyThinking && cached.policies) {
				const conflicts = visible.filter(({ id }) => {
					const policy = cached.policies.get(id);
					return policy && recommendedThinking(policy);
				});
				void this.legacyThinking.review(conflicts.map(({ id }) => id));
			}
			return this.modelsBoundToGroup(visible, group);
		}

		const lastGood = this._lastGoodCacheByKey.get(key);
		const failure = this.activeDiscoveryFailure(key);
		if (failure && !lastGood) {
			throw failure.error;
		}
		if (!failure) {
			this.ensureBackgroundDiscovery(apiKey, key, profile);
		}
		if (!lastGood) {
			// Never hold VS Code's provider sequencer on network I/O. The
			// background operation fires onDidChange when models or status arrive.
			return [];
		}
		this.displayedStale.add(lastGood);
		return this.modelsBoundToGroup(this.filterHiddenModels(lastGood.infos), group, true);
	}

	private modelsBoundToGroup(
		infos: readonly LanguageModelChatInformation[],
		group: ProviderGroupState,
		stale = false
	): LanguageModelChatInformation[] {
		return infos.map((info) => {
			// Discovery caches are shared by credentials, but model instances are
			// group-specific. Cloning prevents two provider groups that use the
			// same key from overwriting each other's request/remediation context.
			const bound = stale
				? {
						...info,
						tooltip: [info.tooltip, vscode.l10n.t("Using cached model information")].filter(Boolean).join("\n"),
					}
				: { ...info };
			if (group.profile) {
				const labeled = {
					...bound,
					id: "gs-" + group.profile.id + "/" + info.id,
					name: info.name + " · " + group.profile.displayName,
				};
				this._modelCredentials.set(labeled, { ...group, modelId: info.id });
				return labeled;
			}
			this._modelCredentials.set(bound, group);
			return bound;
		});
	}

	private filterHiddenModels(infos: LanguageModelChatInformation[]): LanguageModelChatInformation[] {
		return infos.filter((info) => !isModelHidden(info.id));
	}

	async provideLanguageModelChatResponse(
		model: LanguageModelChatInformation,
		messages: readonly LanguageModelChatRequestMessage[],
		options: ProvideLanguageModelChatResponseOptions,
		progress: Progress<vscode.LanguageModelResponsePart>,
		token: CancellationToken
	): Promise<void> {
		const purpose = copilotTitlePurpose(messages, options);
		const updateInput =
			purpose || token.isCancellationRequested
				? undefined
				: this.inputStatus.begin(model, messages, options.tools, this.usesQwenEstimator(model));
		const binding = this._modelCredentials.get(model);
		const run = new RequestRun(binding?.modelId ?? model.id);
		if (purpose) run.title(purpose);
		const tracked = this.createTrackingProgress(run, progress);
		const title = purpose ? new CopilotTitleBuffer() : undefined;
		const streamedProgress = title ?? tracked;
		let usage: TokenUsage | undefined;
		// The BYOK bridge sets this hint. Require a session for POST and local preflight deduplication.
		if (binding && options.modelOptions?._enableThinking === true) this.bridgeCalls.set(run, { group: binding.name });
		let failure: unknown;

		try {
			await this.applyRequestDelay(token);
			if (!binding) {
				throw new Error(
					`GenStudio model "${model.id}" is no longer bound to a VS Code provider group. Open Manage Models and select the model again.`
				);
			}
			const apiKey = binding.apiKey;

			if (binding.profile) {
				const profile = binding.profile;
				if (!this.deployments || !(await this.deployments.list()).some((d) => sameDeployment(d, { apiKey, profile })))
					throw new Error("GenStudio deployment changed. Select the model again.");
				model = { ...model, id: binding.modelId! };
			}
			// A long reply can outlive the discovery TTL. Wait for a shared
			// refresh only when this caller could use the larger allowance.
			const refreshLimits =
				!purpose &&
				options.modelOptions?._enableThinking === true &&
				options.modelOptions.max_tokens === PRACTICAL_MAX_OUTPUT_TOKENS &&
				!!this._lastGoodCacheByKey.get(binding.cacheKey)?.policies?.get(model.id)?.dynamicChatOutputLimit;
			const cache = await this.getModelCache(apiKey, false, token, false, !refreshLimits, binding.profile);
			const genStudioModel = cache.models.find((m) => m.id === model.id);
			// Re-resolve settings even when discovery is stale or an older fetch just finished.
			const current = this.toModelInfo(model, genStudioModel);
			const discovered = cache.rawModels?.find((m) => m.id === model.id);
			const resolved = this.policyFor(
				discovered ?? current,
				current,
				resolveModelRoute(current, this.getRouteConfigs(binding.profile), binding.profile),
				binding.profile
			);
			// A zero TTL means "fetch each time". A successful fetch for this
			// request is usable, but a fallback after a failed refresh is not.
			const policy =
				resolved.dynamicChatOutputLimit &&
				(!discovered ||
					!refreshLimits ||
					this._cacheByKey.get(cache.key) !== cache ||
					this._modelDiscoveryFailures.has(cache.key))
					? { ...resolved, dynamicChatOutputLimit: undefined }
					: resolved;
			const route = policy.route;
			run.route(model.id, route.transport);
			run.context(messages, model.maxInputTokens, model.maxOutputTokens, options.modelOptions?.max_tokens);
			for (const message of messages)
				for (const part of message.content) if (isToolResultPart(part)) run.delivery.historyToolResults++;
			// An existing session can still supply tools after a settings or protocol change.
			if (!policy.tools.enabled && options.tools?.length) {
				if (options.toolMode === vscode.LanguageModelChatToolMode.Required) {
					throw new Error(
						vscode.l10n.t(
							"Tool calling is unavailable for {0} on {1}. Select another model or protocol.",
							model.id,
							route.endpointKind
						)
					);
				}
				options = { ...options, tools: [] };
			}

			logInfo(
				this.output,
				`Starting request id=${run.id} model=${diagnosticModel(model.id)} transport=${route.transport} endpoint=${safeEndpointLabel(route.baseUrl)}`
			);

			if (route.transport === "responses") {
				usage = await this.runResponsesRequest(model, messages, options, streamedProgress, token, apiKey, policy, run);
			} else if (route.transport === "anthropic") {
				usage = await this.runAnthropicRequest(
					model,
					messages,
					options,
					streamedProgress,
					token,
					apiKey,
					genStudioModel,
					policy,
					run
				);
			} else if (route.transport === "vertex") {
				usage = await this.runVertexRequest(
					model,
					messages,
					options,
					streamedProgress,
					token,
					apiKey,
					genStudioModel,
					policy,
					run
				);
			} else {
				usage = await this.runOpenAIRequest(
					model,
					messages,
					options,
					streamedProgress,
					token,
					apiKey,
					genStudioModel,
					policy,
					run
				);
			}
			if (title && !token.isCancellationRequested) title.deliver(run, tracked);
			this.fireUsage(model, route, usage);
		} catch (err) {
			failure = err ?? new Error();
			throw err;
		} finally {
			if (failure instanceof RepeatedBridgeFailure) {
				// No gateway request was made. Keep the original diagnostics and notification.
				logInfo(
					this.output,
					`Suppressed duplicate Copilot retry id=${run.id} original=${failure.previous.id} remaining=${failure.previous.remaining}`
				);
			} else {
				this._lastRequestTime = Date.now();
				const cancelled = token.isCancellationRequested || failure instanceof vscode.CancellationError;
				const report = run.finish(failure, cancelled);
				// Usage is metadata, not a visible response or a reason to repeat a completed tool call.
				const counts = copilotUsage(usage, report);
				if (updateInput && !report.context?.summaryRequest) {
					const input = counts?.prompt_tokens ?? measuredInput(usage, report);
					if (input !== undefined) updateInput(input, counts?.completion_tokens);
				}
				if (counts) {
					try {
						progress.report(new vscode.LanguageModelDataPart(Buffer.from(JSON.stringify(counts)), "usage"));
					} catch {
						logDebug(this.output, "Host did not accept token usage metadata.");
					}
				}
				const key = this.bridgeCalls.get(run)?.key;
				const last = report.attempts.at(-1);
				if (
					key &&
					last?.transportDecision &&
					(report.outcome === "failed" || cancelled) &&
					report.delivery.firstOutputMs === undefined &&
					!report.delivery.uncertain
				) {
					this.bridgeRetries.remember(key, run.id, last.httpStatus, cancelled);
				}
				this.recordRequest(report);
				if (!title && (report.outcome === "failed" || report.outcome === "incomplete")) {
					void showRecoveryError(report, this.extensionVersion)
						.then((shown) => {
							if (!shown)
								return surfaceActionableError(failure, {
									copyDiagnosticReport: () => this.copyDiagnosticReport(report),
									modelId: model.id,
									providerGroup: binding?.name,
									dashboardUrl: binding?.profile?.dashboard ?? this.dashboardUrl,
									managed: !!binding?.profile,
								});
						})
						.catch(() => logWarn(this.output, "Could not display request diagnostics."));
				}
			}
		}
	}

	private usesQwenEstimator(model: LanguageModelChatInformation): boolean {
		const binding = this._modelCredentials.get(model);
		return !!(
			binding && this._lastGoodCacheByKey.get(binding.cacheKey)?.policies?.get(binding.modelId ?? model.id)?.qwenLimits
		);
	}

	async provideTokenCount(
		model: LanguageModelChatInformation,
		text: string | LanguageModelChatRequestMessage,
		token: CancellationToken
	): Promise<number> {
		const qwen = !token.isCancellationRequested && this.usesQwenEstimator(model);
		if (qwen && typeof text === "string") {
			const count = this.qwenToolTokens.estimate(text, () => vscode.lm.tools);
			if (count !== undefined) return count;
		}
		return prepareTokenCount(text, qwen);
	}

	async getDiagnostics(token: CancellationToken): Promise<DiagnosticSnapshot> {
		if (token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		const discoveryUrl = this.getModelDiscoveryUrl();
		const routeCounts = countModelRouteOverrides(
			getGenStudioConfiguration(vscode.workspace).get<unknown>("modelRoutes", [])
		);
		const groups = this.getProviderGroupDiagnostics(true);
		const caches = this.uniqueProviderGroupCaches();
		const discoveryStats = this.sumDiscoveryStats(caches);
		const cacheAges = caches.map((cache) => Date.now() - cache.fetchedAt);
		const firstFailure = [...this._providerGroups.values()]
			.map((group) => this._modelDiscoveryFailures.get(group.cacheKey))
			.find((failure) => failure !== undefined);
		return {
			vscodeVersion: vscode.version,
			requests: await this.getRequestHistory(),
			latestReplay: this.replayStatus.latest,
			lastHistoryReplay: this.replayStatus.lastHistory,
			stale: caches.some((entry) => this.staleModelInformation(entry)),
			providerGroupCount: groups.length,
			modelCount: groups.reduce((sum, group) => sum + group.modelCount, 0),
			discoveryStats,
			routeConfigCount: routeCounts.routeConfigCount,
			exactModelRouteOverrideCount: routeCounts.exactModelRouteOverrideCount,
			cacheAgeMs: cacheAges.length > 0 ? Math.max(...cacheAges) : undefined,
			modelDiscoveryUrl: safeEndpointLabel(discoveryUrl),
			lastError: firstFailure?.category,
			groups,
		};
	}

	async switchDeploymentProtocol(id: string, model: string, transport?: ProtocolSwitchTransport) {
		if (!this.deployments) throw new Error("No deployment store configured.");
		await this.deployments.switchProtocol(id, model, transport);
	}
	async getModelDescriptions(
		refresh: boolean,
		token: CancellationToken,
		visibleOnly = false
	): Promise<GenStudioModelDescription[]> {
		if (refresh) {
			await this.refreshProviderGroups(token);
		}
		const descriptions: GenStudioModelDescription[] = [];
		for (const group of [...this._providerGroups.values()].sort((a, b) => a.name.localeCompare(b.name))) {
			const entry = this._lastGoodCacheByKey.get(group.cacheKey);
			if (!entry) {
				continue;
			}
			const connectionId = this._connectionIds.get(entry) ?? randomUUID();
			this._connectionIds.set(entry, connectionId);
			const infos = visibleOnly ? getVisibleGenStudioTestModels(entry.infos, entry.models, isModelHidden) : entry.infos;
			for (const info of infos) {
				const model = entry.models.find((candidate) => candidate.id === info.id);
				const current = this.toModelInfo(info, model);
				const policy =
					entry.policies?.get(info.id) ??
					this.policyFor(
						entry.rawModels?.find((m) => m.id === info.id) ?? current,
						current,
						resolveModelRoute(current, this.getRouteConfigs(group.profile), group.profile),
						group.profile
					);
				const route = policy.route;
				const defaultRoute = resolveModelRoute(current, [], group.profile);
				const toolCallingDecision = policy.tools;
				descriptions.push({
					connectionId,
					id: info.id,
					group: group.name,
					supportedTransports: policy.supportedTransports,
					deploymentId: group.profile?.id,
					deploymentRoutes: group.profile?.routes,
					transport: route.transport,
					endpointKind: route.endpointKind,
					routeSource: route.source,
					policyDetail: this.policySummary(policy, this.staleModelInformation(entry)),
					defaultTransport: defaultRoute.transport,
					defaultEndpointKind: defaultRoute.endpointKind,
					defaultRouteSource: defaultRoute.source,
					toolCalling: toolCallingDecision.enabled,
					toolCallingSource: toolCallingDecision.source,
					warnOnChatTools: policy.warnOnChatTools,
					imageInput: info.capabilities.imageInput,
					maxInputTokens: info.maxInputTokens,
					maxOutputTokens: info.maxOutputTokens,
				});
			}
		}
		return descriptions;
	}

	/** Return undefined if discovery or settings changed while the user was confirming the test. */
	async testRoute(
		target: Pick<GenStudioModelDescription, "connectionId" | "group" | "id" | "transport">,
		token: CancellationToken,
		run = new RequestRun(target.id, "connection_test")
	) {
		return this.testConnection(target, token, false, run);
	}
	async testToolRoute(
		target: Pick<GenStudioModelDescription, "connectionId" | "group" | "id" | "transport">,
		token: CancellationToken,
		run = new RequestRun(target.id, "tool_test")
	) {
		return this.testConnection(target, token, true, run);
	}
	private async testConnection(
		target: Pick<GenStudioModelDescription, "connectionId" | "group" | "id" | "transport">,
		token: CancellationToken,
		tools: boolean,
		run: RequestRun
	): Promise<number | undefined> {
		for (const group of this._providerGroups.values()) {
			const entry = this._lastGoodCacheByKey.get(group.cacheKey);
			if (!entry || group.name !== target.group || this._connectionIds.get(entry) !== target.connectionId) continue;
			if (this.resolveCacheKey(group.apiKey, group.profile) !== group.cacheKey) return;
			const info = entry.infos.find((item) => item.id === target.id);
			const model = entry.models.find((item) => item.id === target.id);
			if (!info || !model) return;
			const route =
				entry.policies?.get(info.id)?.route ??
				resolveModelRoute(this.toModelInfo(info, model), this.getRouteConfigs(group.profile), group.profile);
			if (route.transport !== target.transport) return;

			run.route(info.id, route.transport);
			const url = this.requestUrl(route, info.id);
			const headers = this.requestHeaders(route, group.apiKey);
			if (tools) {
				const policy = entry.policies?.get(info.id);
				if (!policy?.tools.enabled) return;
				return runToolProbe(policy, url, headers, token, run);
			}
			// One approved request, without retries, conversation state or logging of response data.
			if (token.isCancellationRequested) throw new vscode.CancellationError();
			run.begin("connection_test");
			return fetchWithCancellationAndTimeout(
				url,
				{
					method: "POST",
					redirect: "error",
					headers,
					body: JSON.stringify(
						this.createTestRequestBody(info.id, route.transport, entry.policies?.get(info.id)?.reasoningSupported)
					),
				},
				token,
				30_000,
				async (response) => {
					try {
						const metrics = run.headers(response.status, response.headers);
						if (response.status === 429) throw await readHttpErrorResponse(response, true);
						if (route.transport === "vertex" && response.ok) {
							// An endpoint can return HTTP 200 with an empty body or a
							// JSON array. Require the same valid SSE reply as a chat.
							const stream = response.body;
							if (!stream) throw new StreamParseError("Missing Gemini stream.");
							if (metrics) observeSse(stream, metrics);
							const api = new VertexApi();
							try {
								await api.processStreamingResponse(stream, { report() {} }, token);
							} finally {
								run.parsedGemini(api.output);
							}
							// The parser requires visible text or a tool call. This probe
							// has no tools and must not accept a truncated answer.
							if (!api.responseComplete || api.output.some(({ part }) => "functionCall" in part))
								throw new StreamParseError("Incomplete Gemini connection test.");
						}
						return response.status;
					} finally {
						await response.body?.cancel().catch(() => {});
					}
				}
			);
		}
	}

	private createTrackingProgress(
		run: RequestRun,
		progress: Progress<vscode.LanguageModelResponsePart>
	): Progress<vscode.LanguageModelResponsePart> {
		return {
			report(part) {
				const delivery = run.delivery;
				const tool = part instanceof vscode.LanguageModelToolCallPart;
				if (tool) delivery.toolsAttempted++;
				try {
					progress.report(part);
				} catch {
					delivery.uncertain = true;
					// Copilot may already have accepted the part. Never retry this handoff.
					throw new Error("Unable to confirm delivery to Copilot.");
				}
				run.output();
				if (tool) delivery.toolsSubmitted++;
				else if (part instanceof vscode.LanguageModelTextPart) delivery.textBytes += Buffer.byteLength(part.value);
				else delivery.otherParts++;
			},
		};
	}

	private async getModelCache(
		apiKey: string,
		_silent: boolean,
		token: CancellationToken,
		force = false,
		allowStaleWhileRefreshing = false,
		profile?: ProviderProfile
	): Promise<ModelCacheEntry> {
		const key = this.resolveCacheKey(apiKey, profile);
		if (force) {
			this.cancelModelDiscovery(key);
			this._cacheByKey.delete(key);
			this._modelDiscoveryFailures.delete(key);
		}
		const cached = this._cacheByKey.get(key);
		if (!force && cached && this.isCacheFresh(cached)) {
			return cached;
		}
		const lastGood = this._lastGoodCacheByKey.get(key);
		if (!force && allowStaleWhileRefreshing && lastGood) {
			if (!this.activeDiscoveryFailure(key)) {
				this.ensureBackgroundDiscovery(apiKey, key, profile);
			}
			return lastGood;
		}
		const failure = !force ? this.activeDiscoveryFailure(key) : undefined;
		if (failure) {
			if (lastGood) {
				return lastGood;
			}
			throw failure.error;
		}

		try {
			return await this.waitForDiscovery(this.startModelDiscovery(apiKey, key, force, profile).promise, token);
		} catch (err) {
			if (err instanceof vscode.CancellationError) {
				throw err;
			}
			const fallback = this._lastGoodCacheByKey.get(key);
			if (fallback) {
				logWarn(
					this.output,
					`Model discovery failed; using last-known models: ${sanitizeForLog(
						err instanceof Error ? err.message : String(err)
					)}`
				);
				return fallback;
			}
			throw err;
		}
	}

	private startModelDiscovery(
		apiKey: string,
		key: string,
		force = false,
		profile?: ProviderProfile
	): ModelDiscoveryOperation {
		if (force) {
			this.cancelModelDiscovery(key);
			this._cacheByKey.delete(key);
			this._modelDiscoveryFailures.delete(key);
		}
		const existing = this._modelDiscoveryOperations.get(key);
		if (existing) {
			return existing;
		}

		const generation = this._cacheGeneration;
		const cancellation = new vscode.CancellationTokenSource();
		const fetchPromise = this.fetchAndNormalizeModels(apiKey, key, cancellation.token, profile);
		const trackedPromise = fetchPromise
			.then((entry) => {
				if (generation === this._cacheGeneration) {
					const previous = this._lastGoodCacheByKey.get(key);
					const previousFailure = this._modelDiscoveryFailures.delete(key);
					this.clearModelDiscoveryRetry(key);
					this._cacheByKey.set(key, entry);
					this._lastGoodCacheByKey.set(key, entry);
					if (
						!previous ||
						previous.signature !== entry.signature ||
						previousFailure ||
						(this.displayedStale.has(previous) && this.isCacheFresh(entry))
					) {
						this._onDidChange.fire();
					}
				}
				return entry;
			})
			.catch((err) => {
				if (err instanceof vscode.CancellationError) {
					throw err;
				}
				if (generation === this._cacheGeneration) {
					const lastGood = this._lastGoodCacheByKey.get(key);
					if (lastGood) this.displayedStale.add(lastGood);
					const changed = this.recordDiscoveryFailure(key, err);
					if (changed) {
						this._onDidChange.fire();
					}
				}
				throw err;
			})
			.finally(() => {
				const current = this._modelDiscoveryOperations.get(key);
				if (current?.promise === trackedPromise) {
					this._modelDiscoveryOperations.delete(key);
					cancellation.dispose();
				}
			});
		const operation = { promise: trackedPromise, cancellation };
		this._modelDiscoveryOperations.set(key, operation);
		return operation;
	}

	private ensureBackgroundDiscovery(apiKey: string, key: string, profile?: ProviderProfile): void {
		void this.startModelDiscovery(apiKey, key, false, profile).promise.catch((err) => {
			if (err instanceof vscode.CancellationError) {
				return;
			}
			logWarn(
				this.output,
				`Background model discovery failed: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`
			);
		});
	}

	private async fetchAndNormalizeModels(
		apiKey: string,
		key: string,
		token: CancellationToken,
		profile?: ProviderProfile
	): Promise<ModelCacheEntry> {
		const discovery = await fetchModels(apiKey, this.userAgent, this.output, token, profile?.discovery);
		return this.createCacheEntry(discovery, key, Date.now(), profile);
	}

	private createCacheEntry(
		discovery: NormalizedGenStudioModelsResponse,
		key: string,
		fetchedAt: number,
		profile?: ProviderProfile
	): ModelCacheEntry {
		const selection = selectGenStudioChatModels(discovery.models);
		const resolved = this.resolveModels(selection.models, profile);
		const discoveryStats: ModelDiscoveryStats = {
			rawModelCount: discovery.rawModelCount,
			chatModelCount: resolved.models.length,
			nonChatModelCount: selection.nonChatModelCount,
			unknownModelTypeCount: selection.unknownModelTypeCount,
			malformedModelCount: discovery.malformedModelCount,
			duplicateModelCount: discovery.duplicateModelCount,
			liveOutputLimitCount: selection.liveOutputLimitCount,
		};
		logInfo(
			this.output,
			`Discovered ${discoveryStats.rawModelCount} model rows: ${discoveryStats.chatModelCount} chat-eligible, ` +
				`${discoveryStats.nonChatModelCount} non-chat filtered, ${discoveryStats.unknownModelTypeCount} unknown-type filtered, ` +
				`${discoveryStats.malformedModelCount} malformed, ${discoveryStats.duplicateModelCount} duplicate; ` +
				`${discoveryStats.liveOutputLimitCount} live output limits applied`
		);
		if (discoveryStats.unknownModelTypeCount > 0) {
			logWarn(
				this.output,
				`Excluded ${discoveryStats.unknownModelTypeCount} models with unknown or missing model_type values`
			);
		}
		const entry: ModelCacheEntry = {
			key,
			...resolved,
			discoveryStats,
			fetchedAt,
			signature: "",
		};
		entry.signature = this.cacheEntrySignature(entry);
		return entry;
	}

	private resolveModels(rawModels: GenStudioModelInfo[], profile?: ProviderProfile) {
		const routeConfigs = this.getRouteConfigs(profile);
		const deployment = profile ?? this.defaultProfile();
		const cloud = isCloudProfile(deployment);
		const models = rawModels.map((model) => enrichModelForDeployment(model, cloud));
		const policies = new Map<string, ResolvedModelPolicy>();
		const infos = models.map((model, index) => {
			const route = resolveModelRoute(model, routeConfigs, deployment);
			const policy = this.policyFor(rawModels[index], model, route, deployment);
			policies.set(model.id, policy);
			return this.toLanguageModelInfo(model, route, policy);
		});
		return { models, infos, policies, rawModels };
	}

	private policyFor(
		raw: GenStudioModelInfo,
		model: GenStudioModelInfo,
		route: ModelRoute,
		profile = this.defaultProfile()
	): ResolvedModelPolicy {
		const cfg = getGenStudioConfiguration(vscode.workspace);
		const source = this.legacyThinking?.source(model.id);
		const policy = resolveModelPolicy(
			raw,
			model,
			route,
			{
				images: {
					enablePatterns: cfg.get<string[]>("imageInputModels", []),
					disablePatterns: cfg.get<string[]>("disableImageInputModels", []),
					verifiedPatterns: VERIFIED_IMAGE_INPUT_MODEL_PATTERNS,
				},
				tools: this.getToolCallingCapabilityConfig(),
				disabled: getEffectiveDisableThinkingPatterns(cfg),
				enabledReplay: getThinkingRoundTripPatterns(cfg),
				explicitDisable: isThinkingExplicitlyDisabled(model.id, cfg),
				disableRule: source
					? {
							source: source === "infiniai.disableThinkingForModels" ? "infiniai" : "genstudio",
							scope: this.legacyThinking?.scope(model.id),
							pattern: this.legacyThinking?.pattern(model.id),
						}
					: undefined,
				longDecodeMaxTokens: cfg.get<number>("gemini.longDecodeMaxTokens", 0),
			},
			isCloudProfile(profile)
		);
		return this.legacyThinking?.isRestored(model.id) ? (recommendedThinking(policy) ?? policy) : policy;
	}
	private policySummary(policy: ResolvedModelPolicy, stale = false): string {
		const controls = resolveReplayControls(policy);
		const source = (v: ResolvedModelPolicy["contextSource"]) =>
			v === "api"
				? vscode.l10n.t("Model service")
				: v === "catalog"
					? vscode.l10n.t("Built-in catalog")
					: vscode.l10n.t("Estimated");
		const scope = controls.enabled
			? vscode.l10n.t(
					"Default reasoning replay: {0}",
					policy.profile.replayScope === "all-assistant-messages"
						? vscode.l10n.t("Replies and tool calls")
						: vscode.l10n.t("Tool calls only")
				)
			: vscode.l10n.t("Default reasoning replay is off");
		const label = policy.hasReplayProfile
			? vscode.l10n.t("Built-in reasoning replay profile available")
			: vscode.l10n.t("No built-in replay profile for this endpoint and model");
		const origin = {
			user: vscode.l10n.t("User settings"),
			api: source("api"),
			catalog: source("catalog"),
			inferred: vscode.l10n.t("Model name"),
		};
		const sources = {
			api: vscode.l10n.t("Model service"),
			"api-protocol": vscode.l10n.t("Protocol metadata"),
			catalog: source("catalog"),
			extension: vscode.l10n.t("Built-in rules"),
			family: vscode.l10n.t("Model family"),
			inferred: vscode.l10n.t("Inferred from model type"),
			unknown: vscode.l10n.t("Not yet confirmed"),
			"user-disabled": origin.user,
			"user-enabled": origin.user,
		};
		return [
			policy.tools.enabled
				? vscode.l10n.t("Agent tools enabled ({0})", sources[policy.toolsOrigin])
				: policy.toolsOrigin === "unknown"
					? vscode.l10n.t("Tool support unconfirmed. Agent is unavailable by default.")
					: vscode.l10n.t("Agent tools off ({0})", sources[policy.toolsOrigin]),
			policy.imageInput
				? vscode.l10n.t("Image input enabled ({0})", sources[policy.imageOrigin])
				: vscode.l10n.t("Image input off ({0})", sources[policy.imageOrigin]),
			label,
			vscode.l10n.t("Protocol selected by {0}", origin[policy.protocolSource]),
			policy.supportedTransports?.length
				? vscode.l10n.t("Declared protocols: {0}", policy.supportedTransports.map(endpointKindForTransport).join(", "))
				: "",
			...(policy.route.transport === "openai" || policy.route.transport === "anthropic"
				? [formatThinkingDiagnostic(controls.diagnostic, policy.id)]
				: []),
			scope,
			vscode.l10n.t(
				"Context and output limit sources: {0} / {1}",
				source(policy.contextSource),
				source(policy.outputSource)
			),
			stale ? vscode.l10n.t("Using cached model information") : "",
		]
			.filter(Boolean)
			.join(" · ");
	}
	private toLanguageModelInfo(
		model: GenStudioModelInfo,
		route: ModelRoute,
		policy = this.policyFor(model, model, route)
	): LanguageModelChatInformation {
		const { maxInputTokens: maxInput, maxOutputTokens: maxOutput } = policy.budget;
		const { providerMaxOutput, imageInput } = policy;
		const toolCalling = policy.tools.enabled;
		const translateModelConfiguration = (message: string, ...args: readonly (string | number | boolean)[]): string =>
			vscode.l10n.t(message, ...args);

		// The picker offers single-request limits. The default budget can reserve
		// more space for Gemini 4 when the user opts into multi-request generation.
		const modelConfigSchema = buildGenStudioModelConfigurationSchema(
			model,
			route.transport === "openai" ? (policy.dynamicChatOutputLimit ?? maxOutput) : (providerMaxOutput ?? maxOutput),
			route.transport,
			translateModelConfiguration,
			policy.profile
		);
		// Suppress controls that a service restriction or an effective rule
		// would override even with Enabled selected in the picker.
		if (
			(policy.reasoningSupported === false || resolveReplayControls(policy, "enabled").disabled) &&
			modelConfigSchema
		) {
			delete modelConfigSchema.properties.reasoningEffort;
			delete modelConfigSchema.properties.thinkingMode;
		}
		const modelTypeLabel = formatGenStudioModelType(model.model_type);
		// The legacy catalog text can describe a different endpoint and tool set.
		const tooltip = [
			`GenStudio Model ${model.id}`,
			modelTypeLabel ? `Type: ${modelTypeLabel}` : undefined,
			model.context_length || policy.qwenLimits
				? `Context: ${policy.contextLength.toLocaleString("en-US")} tokens`
				: undefined,
			providerMaxOutput ? `Max output: ${providerMaxOutput.toLocaleString("en-US")} tokens` : undefined,
			vscode.l10n.t(
				'Thinking replay cache is encrypted locally by default. Set genstudio.thinkingReplayStore to "memory" to keep it off disk.'
			),
		].filter((line): line is string => line !== undefined);

		return makeUserSelectableLanguageModelInfo(
			{
				id: model.id,
				name: model.displayName ?? model.id,
				tooltip: appendModelConfigurationSummaryToTooltip(
					tooltip.join("\n") + "\n" + this.policySummary(policy),
					modelConfigSchema,
					translateModelConfiguration
				),
				detail: [toolCalling ? vscode.l10n.t("Agent") : vscode.l10n.t("Chat only"), route.endpointKind, modelTypeLabel]
					.filter(Boolean)
					.join(" · "),
				family: model.family ?? inferModelFamily(model.id),
				version: resolveGenStudioModelVersion(model),
				maxInputTokens: maxInput,
				maxOutputTokens: maxOutput,
				capabilities: {
					toolCalling,
					imageInput,
				},
			},
			modelConfigSchema
		);
	}

	private getToolCallingCapabilityConfig(): ToolCallingCapabilityConfig {
		const cfg = getGenStudioConfiguration(vscode.workspace);
		return {
			enablePatterns: cfg.get<string[]>("toolCallingModels", []),
			verifiedPatterns: DEFAULT_TOOL_CALLING_MODEL_PATTERNS,
			disablePatterns: cfg.get<string[]>("disableToolCallingModels", []),
		};
	}

	private toModelInfo(
		model: LanguageModelChatInformation,
		genStudioModel: GenStudioModelInfo | undefined
	): GenStudioModelInfo {
		return (
			genStudioModel ?? {
				id: model.id,
				object: "model",
				created: Number(model.version) || 0,
				owned_by: "infiniai",
				family: model.family,
				context_length: model.maxInputTokens + model.maxOutputTokens,
				max_tokens: model.maxOutputTokens,
			}
		);
	}

	private requestContext(
		policy: ResolvedModelPolicy,
		apiKey: string,
		options: ProvideLanguageModelChatResponseOptions
	) {
		const { id: modelId, route, profile } = policy;
		const endpoint = this.requestUrl(route, modelId);
		const { sessionId, ...replay } = windowReplay(
			options,
			{
				apiKey,
				endpoint,
				deploymentId: route.deploymentId,
				modelId,
				transport: route.transport,
				profileId: profile.id,
			},
			policy.promptCacheKey === true
		);
		const headers = this.requestHeaders(route, apiKey);
		if (sessionId) headers["session-id"] = sessionId;
		return { endpoint, headers, ...replay };
	}

	private async runResponsesRequest(
		model: LanguageModelChatInformation,
		messages: readonly LanguageModelChatRequestMessage[],
		options: ProvideLanguageModelChatResponseOptions,
		progress: Progress<vscode.LanguageModelResponsePart>,
		token: CancellationToken,
		apiKey: string,
		policy: ResolvedModelPolicy,
		run: RequestRun
	): Promise<TokenUsage | undefined> {
		const { profile } = policy;
		const {
			endpoint,
			headers,
			store: thinkingReplayStore,
			conversationId,
			replayScopeKey,
			promptCacheKey,
		} = this.requestContext(policy, apiKey, options);
		const visible = new OpenaiApi()
			.convertMessages(messages, { includeReasoningInRequest: false })
			.map(canonicalResponsesMessage);
		await thinkingReplayStore.prune();
		const replay = responsesReplay(
			thinkingReplayStore,
			visible,
			model.id,
			profile.id,
			conversationId && replayScopeKey,
			policy.reasoningSupported !== false
		);
		let finish: ReturnType<ReplayDiagnostics["record"]> | undefined;
		try {
			const body = buildResponsesRequest({
				model: model.id,
				messages: visible,
				options,
				maxOutputTokens: policy.providerMaxOutput ?? model.maxOutputTokens,
				lookup: replay.lookup,
				promptCacheKey,
				reasoningSupported: policy.reasoningSupported,
			});
			finish = this.replayStatus.record(run.replay(replay.snapshot()));
			const started = performance.now();
			const response = await this.postJsonWithRetry(run, endpoint, headers, body, token);
			if (!response.body) throw new Error("Missing Responses stream.");
			const result = await processResponsesStream(response.body, progress, token, body, started);
			if (token.isCancellationRequested) throw new vscode.CancellationError();
			await replay.commit(result.output);
			finish("completed");
			return result.usage;
		} catch (error) {
			if (
				error instanceof ResponsesOutputLimitError &&
				!token.isCancellationRequested &&
				!run.isTitle &&
				!run.isSummaryRequest &&
				!run.wire?.calls
			) {
				run.incomplete();
				finish?.("incomplete");
				return error.usage;
			}
			finish?.(token.isCancellationRequested ? "cancelled" : "failed");
			throw error;
		} finally {
			replay.abort();
		}
	}

	private async runOpenAIRequest(
		model: LanguageModelChatInformation,
		messages: readonly LanguageModelChatRequestMessage[],
		options: ProvideLanguageModelChatResponseOptions,
		progress: Progress<vscode.LanguageModelResponsePart>,
		token: CancellationToken,
		apiKey: string,
		genStudioModel: GenStudioModelInfo | undefined,
		policy: ResolvedModelPolicy,
		run: RequestRun
	): Promise<TokenUsage | undefined> {
		const isTitle = run.isTitle;
		const { route, profile: reasoningProfile } = policy;
		const converter = new OpenaiApi();
		const openaiMessages = converter.convertMessages(messages, { includeReasoningInRequest: false });

		const modelConfiguration = resolveGenStudioModelConfiguration(options, {
			maxOutputTokens: resolveProviderMaxOutputTokens(genStudioModel, model.maxOutputTokens),
		});
		// Qwen can disable thinking to fit the host's short title budget.
		const quietTitle =
			isTitle &&
			reasoningProfile.canDisableThinking &&
			reasoningProfile.currentTurnControl.kind === "qwen-enable-thinking" &&
			policy.reasoningSupported !== false;
		const configuredMode = quietTitle ? "disabled" : modelConfiguration.thinkingMode;
		const {
			defaultRequestThinkingMode,
			forceDisableThinking,
			effectiveForceDisableThinking,
			userOptedIntoRoundTrip,
			replayRequiredByProfile,
			thinkingMode,
			diagnostic: resolvedDiagnostic,
		} = resolveReplayControls(policy, configuredMode);
		const diagnostic = quietTitle ? ({ effective: "disabled", source: "title" } as const) : resolvedDiagnostic;
		run.thinking(diagnostic);
		const {
			endpoint,
			headers,
			store: thinkingReplayStore,
			conversationId,
			replayScopeKey,
		} = this.requestContext(policy, apiKey, options);
		const captureAssistantMessages = !!conversationId && reasoningProfile.replayScope === "all-assistant-messages";
		await thinkingReplayStore.prune();
		const transcript = policy.qwenLimits && localTranscript(this.workspaceStorage, conversationId, openaiMessages);
		const replayPreflight = applyThinkingReplay({
			localTranscript: transcript,
			modelId: model.id,
			profile: reasoningProfile,
			messages: openaiMessages,
			store: thinkingReplayStore,
			replayScopeKey,
			allowAssistantLookup: !!conversationId,
		});
		const replayCarrier = isStoredReplayCarrier(reasoningProfile.replayCarrier)
			? reasoningProfile.replayCarrier
			: "reasoning_content";
		// Live probes against the GenStudio gateway (kimi-k3, kimi-k2.7-code, and kimi-k2.6 with
		// thinking.keep "all"; stream and non-stream) accept assistant history whose
		// reasoning_content is absent, empty, or mixed across plain and tool-call turns, so
		// profiles that allow missing replay payloads degrade gracefully instead of failing
		// the request locally.
		const allowMissingReplay =
			reasoningProfile.replayRisk === "reasoning-content-best-effort-after-tool-call" ||
			reasoningProfile.allowsMissingReplayPayload;
		const replayDecision = decideThinkingReplayRequest({
			userOptedIntoRoundTrip,
			replayRequiredByProfile,
			allowMissingReplay,
			resetThinkingHistoryOnReplayGap: reasoningProfile.resetThinkingHistoryOnReplayGap,
			preflight: replayPreflight,
			failureContext: {
				modelId: model.id,
				transport: route.transport,
				profileId: reasoningProfile.id,
				carrier: replayCarrier,
			},
		});
		const snapshot = (messages: unknown, body?: unknown) =>
			this.replayStatus.record(
				run.replay(replaySnapshot(policy, replayPreflight, replayDecision, !!conversationId, messages, body))
			);
		if (replayDecision.failLocalReason) {
			snapshot(replayPreflight.messages);
			logWarn(this.output, sanitizeForLog(replayDecision.failLocalReason, 600));
			throw new Error(replayDecision.failLocalReason);
		}
		// A retained reply after compaction may be a strict lookup miss even
		// though a unique empty observation rules it out of replay diagnostics.
		const emptyTurns = new Set(replayPreflight.emptyTurnIndexes);
		const missingReplies = replayPreflight.missingAssistantMessageIndexes.filter((i) => !emptyTurns.has(i)).length;
		if (
			replayDecision.allowThinkingRoundTrip &&
			!replayDecision.resetThinkingHistory &&
			(missingReplies ||
				replayPreflight.missingCallIds.length ||
				replayPreflight.conflictingCallIds.length ||
				replayPreflight.conflictingAssistantMessageIndexes.length)
		) {
			logWarn(
				this.output,
				`Thinking replay proceeding with gaps model=${sanitizeForLog(model.id, 120)} ` +
					`missingToolCallReasoning=${replayPreflight.missingCallIds.length} ` +
					`conflictingToolCallReasoning=${replayPreflight.conflictingCallIds.length} ` +
					`missingAssistantReasoning=${missingReplies} ` +
					`conflictingAssistantReasoning=${replayPreflight.conflictingAssistantMessageIndexes.length}`
			);
		}
		const requestMessages =
			replayDecision.allowThinkingRoundTrip && !replayDecision.resetThinkingHistory
				? replayPreflight.messages
				: openaiMessages;
		const captureDisabledThinkingObservation = shouldCaptureDisabledThinkingObservation({
			profile: reasoningProfile,
			configuredThinkingMode: configuredMode,
			forceDisableThinking: effectiveForceDisableThinking,
			allowThinkingRoundTrip: replayDecision.allowThinkingRoundTrip,
		});
		let finish: ReturnType<ReplayDiagnostics["record"]> | undefined;
		const pendingThinkingTurn =
			!isTitle && (replayDecision.allowThinkingRoundTrip || captureDisabledThinkingObservation)
				? thinkingReplayStore.beginTurn({
						modelId: model.id,
						profileId: reasoningProfile.id,
						transport: reasoningProfile.transport,
						carrier: replayCarrier,
						replayScopeKey,
						...(replayPreflight.capturePrefix ?? openAIReplayPrefix(openaiMessages)),
						continuation: replayPreflight.continuation,
						bindCompaction:
							captureAssistantMessages &&
							replayCarrier === "reasoning_content" &&
							replayDecision.allowThinkingRoundTrip &&
							reasoningProfile.allowsMissingReplayPayload &&
							!reasoningProfile.resetThinkingHistoryOnReplayGap
								? transcript
									? prepareLocalBinding(openaiMessages, transcript)
									: prepareCompactionBinding(openaiMessages)
								: undefined,
						captureAssistantMessages,
						allowsMissingReplayPayload:
							reasoningProfile.allowsMissingReplayPayload || captureDisabledThinkingObservation,
					})
				: undefined;
		let openaiApi: OpenaiApi;
		try {
			const suppressResponseThinking = thinkingMode === "disabled" || policy.reasoningSupported === false;
			openaiApi = new OpenaiApi({
				thinkingReplayStore: pendingThinkingTurn ? thinkingReplayStore : undefined,
				pendingThinkingTurn,
				emitThinkingParts: !suppressResponseThinking,
				emitEmptyReplyFallback: !isTitle,
				replayCarrier,
			});
			let requestBody: Record<string, unknown> = {
				model: model.id,
				messages: requestMessages,
				stream: true,
				stream_options: { include_usage: true },
			};
			requestBody = openaiApi.prepareRequestBody(
				requestBody,
				genStudioModel,
				options,
				replayDecision.allowThinkingRoundTrip,
				policy.providerMaxOutput ?? model.maxOutputTokens,
				{ profile: reasoningProfile, thinkingMode }
			);
			// K3.1 Pro can spend all 32 title tokens on mandatory reasoning. Replace only
			// the recognized title hint, before applying user, model and policy limits.
			const titlePolicy = isTitle ? reasoningProfile.chatTitle : undefined;
			if (titlePolicy) requestBody.reasoning_effort = titlePolicy.reasoningEffort;
			const budgetOptions = titlePolicy
				? { modelOptions: { ...options.modelOptions, max_tokens: titlePolicy.maxTokens } }
				: options;
			const replayPreservationControls =
				!isTitle &&
				buildReplayPreservationRequestControls({
					allowThinkingRoundTrip: replayDecision.allowThinkingRoundTrip,
					profile: reasoningProfile,
					configuredThinkingMode: configuredMode,
					resetThinkingHistory: replayDecision.resetThinkingHistory,
				});
			if (replayPreservationControls) {
				applyReasoningRequestControls(requestBody, reasoningProfile, replayPreservationControls);
			}
			if (policy.reasoningSupported === false) removeReasoningOptions(requestBody);
			const thinkingDisabled = requestBodyHasDisabledThinking(requestBody);
			const modeLimits =
				policy.qwenLimits?.[policy.reasoningSupported === false || thinkingDisabled ? "nonThinking" : "thinking"];
			if (modeLimits) run.chatInputLimit(modeLimits.input, policy.contextLength, requestMessages);
			const measuredScope =
				modeLimits && policy.contextLength === QWEN4_MAX_CONTEXT && conversationId && !isTitle
					? replayScopeKey
					: undefined;
			const remaining =
				measuredScope && modeLimits
					? this.qwenPromptBudget.remaining(measuredScope, requestBody, modeLimits.input)
					: undefined;
			applyChatCompletionsOutputBudget(
				requestBody,
				budgetOptions,
				model.maxOutputTokens,
				policy.budget.maxOutputTokens,
				policy.dynamicChatOutputLimit &&
					!isTitle &&
					!run.isSummaryRequest &&
					conversationId &&
					model.maxInputTokens === policy.budget.maxInputTokens
					? { context: policy.contextLength, maximum: policy.dynamicChatOutputLimit }
					: undefined,
				modeLimits && Math.min(modeLimits.output, remaining ?? modeLimits.output)
			);
			if (titlePolicy) run.titleOutputLimit(requestBody.max_completion_tokens ?? requestBody.max_tokens);
			if (!isTitle && model.id === "qwen4-max")
				run.chatOutputLimit(requestBody.max_completion_tokens ?? requestBody.max_tokens);
			run.chatCacheRequest(requestBody);
			const thinkingSummary = summarizeThinkingMessages(requestMessages);
			const requestInitiator = (options as { requestInitiator?: unknown }).requestInitiator;
			if (thinkingDisabled) {
				logInfo(
					this.output,
					`Thinking disabled for request model=${sanitizeForLog(model.id, 120)} source=${diagnostic.source}`
				);
			}
			logDebug(
				this.output,
				`Thinking guard model=${sanitizeForLog(model.id, 120)} vscode=${sanitizeForLog(vscode.version, 40)} ` +
					`app=${sanitizeForLog(vscode.env.appName, 80)} transport=OpenAI ` +
					`requestInitiator=${sanitizeForLog(String(requestInitiator ?? ""), 120)} ` +
					`hasThinkingPartApi=${hasThinkingPartApi()} ` +
					`reasoningProfile=${sanitizeForLog(reasoningProfile.id, 120)} ` +
					`reasoningDialect=${sanitizeForLog(reasoningProfile.currentTurnControl.kind, 120)} ` +
					`replayCarrier=${sanitizeForLog(reasoningProfile.replayCarrier, 120)} ` +
					`forceDisable=${forceDisableThinking} ` +
					`profileDefaultThinkingMode=${sanitizeForLog(String(defaultRequestThinkingMode ?? ""), 40)} ` +
					`roundTripOptIn=${userOptedIntoRoundTrip} ` +
					`roundTripAllowed=${replayDecision.allowThinkingRoundTrip} ` +
					`roundTripReplayed=${replayPreflight.replayedCount} ` +
					`roundTripObservedEmpty=${replayPreflight.observedWithoutReplayPayloadCount} ` +
					`roundTripMissing=${replayPreflight.missingCallIds.length} ` +
					`roundTripConflicts=${replayPreflight.conflictingCallIds.length} ` +
					`roundTripMissingAssistantMessages=${missingReplies} ` +
					`roundTripConflictingAssistantMessages=${replayPreflight.conflictingAssistantMessageIndexes.length} ` +
					`roundTripReset=${replayDecision.resetThinkingHistory === true} ` +
					`roundTripResetReason=${sanitizeForLog(replayDecision.resetReason ?? "none", 40)} ` +
					`thinkingDisabled=${thinkingDisabled} ` +
					`thinkingSource=${diagnostic.source} ` +
					`assistantToolCalls=${thinkingSummary.assistantToolCallCount} ` +
					`assistantReasoning=${thinkingSummary.assistantReasoningCount} ` +
					`assistantToolCallsMissingReasoning=${thinkingSummary.assistantToolCallMissingReasoningCount}`
			);
			let response: Response;
			try {
				finish = snapshot(requestBody.messages, requestBody);
				openaiApi.startTiming();
				response = await this.postJsonWithRetry(run, endpoint, headers, requestBody, token);
			} catch (err) {
				if (err instanceof HttpError) {
					logWarn(
						this.output,
						`GenStudio request rejected status=${err.status} model=${sanitizeForLog(model.id, 120)} ` +
							`messages=${requestMessages.length} tools=${Array.isArray(requestBody.tools) ? requestBody.tools.length : 0} ` +
							`shape=${sanitizeForLog(summarizeOpenAIRequestShapeForLog(requestMessages), 4000)}`
					);
				}
				throw err;
			}
			if (!response.body) {
				throw new Error("No response body from GenStudio API");
			}
			await openaiApi.processStreamingResponse(response.body, progress, token);
			if (
				measuredScope &&
				modeLimits &&
				!run.isSummaryRequest &&
				!token.isCancellationRequested &&
				openaiApi.lastUsage
			) {
				this.qwenPromptBudget.remember(measuredScope, requestBody, modeLimits.input, openaiApi.lastUsage.inputTokens);
			}
			if (!openaiApi.responseComplete) {
				if (!openaiApi.hasVisibleModelText) run.delivery.noVisibleModelText = true;
				run.incomplete();
			}
			finish(token.isCancellationRequested ? "cancelled" : openaiApi.responseComplete ? "completed" : "incomplete");
		} catch (error) {
			finish?.(token.isCancellationRequested ? "cancelled" : "failed");
			throw error;
		} finally {
			// Also release a pending turn if request preparation, transport or body validation failed.
			if (pendingThinkingTurn) thinkingReplayStore.abort(pendingThinkingTurn.turnId);
		}
		// Info level so users can self-serve which backing deployment answered:
		// this is the model value from the RESPONSE body, not the request.
		logInfo(
			this.output,
			`Response body model=${sanitizeForLog(openaiApi.lastResponseModel ?? "<absent>", 120)} ` +
				`requestedModel=${sanitizeForLog(model.id, 120)}`
		);
		return openaiApi.lastUsage;
	}

	private async runAnthropicRequest(
		model: LanguageModelChatInformation,
		messages: readonly LanguageModelChatRequestMessage[],
		options: ProvideLanguageModelChatResponseOptions,
		progress: Progress<vscode.LanguageModelResponsePart>,
		token: CancellationToken,
		apiKey: string,
		genStudioModel: GenStudioModelInfo | undefined,
		policy: ResolvedModelPolicy,
		run: RequestRun
	): Promise<TokenUsage | undefined> {
		const { route, profile: reasoningProfile } = policy;
		const converter = new AnthropicApi();
		const { messages: anthropicMessages, system } = converter.convertInput(messages, {
			includeReasoningInRequest: false,
			supportParameters: "",
			joinAssistantFragments: reasoningProfile.replayScope === "all-assistant-messages",
		});

		const modelConfiguration = resolveGenStudioModelConfiguration(options, {
			maxOutputTokens: resolveProviderMaxOutputTokens(genStudioModel, model.maxOutputTokens),
		});
		const {
			defaultRequestThinkingMode,
			forceDisableThinking,
			userOptedIntoRoundTrip,
			replayRequiredByProfile,
			thinkingMode,
			diagnostic,
		} = resolveReplayControls(policy, modelConfiguration.thinkingMode);
		run.thinking(diagnostic);
		const {
			endpoint,
			headers,
			store: thinkingReplayStore,
			conversationId,
			replayScopeKey,
		} = this.requestContext(policy, apiKey, options);
		const captureAssistantMessages = !!conversationId && reasoningProfile.replayScope === "all-assistant-messages";
		await thinkingReplayStore.prune();
		const cache = this.messagesCache;
		// Resolve the actual tools and system before looking up Claude signatures.
		// Other dialects retain their original ungrouped replay keys.
		let requestBody: AnthropicRequestBody = converter.prepareRequestBody(
			{
				model: model.id,
				...(system && { system }),
				messages: anthropicMessages,
				stream: true,
				max_tokens: model.maxOutputTokens || DEFAULT_MAX_TOKENS,
			},
			genStudioModel,
			options,
			policy.providerMaxOutput ?? model.maxOutputTokens,
			reasoningProfile
		);
		const signed = reasoningProfile.replayRisk === "anthropic-signed-best-effort";
		// A required tool can suppress adaptive thinking for this request.
		if (signed && diagnostic.effective === "enabled" && !requestBody.thinking) {
			run.thinking({ effective: "auto", source: "default" });
		}
		const replayPreflight = applyAnthropicThinkingReplay({
			modelId: model.id,
			profile: reasoningProfile,
			messages: signed ? requestBody.messages : anthropicMessages,
			signedContext: signed ? requestBody : undefined,
			store: thinkingReplayStore,
			replayScopeKey,
			allowAssistantLookup: !!conversationId,
		});
		const replayCarrier = isStoredReplayCarrier(reasoningProfile.replayCarrier)
			? reasoningProfile.replayCarrier
			: "anthropic_thinking_block";
		const allowMissingReplay =
			reasoningProfile.replayRisk === "reasoning-content-best-effort-after-tool-call" ||
			reasoningProfile.allowsMissingReplayPayload;
		const replayDecision = decideThinkingReplayRequest({
			userOptedIntoRoundTrip,
			replayRequiredByProfile,
			allowMissingReplay,
			preflight: replayPreflight,
			failureContext: {
				modelId: model.id,
				transport: route.transport,
				profileId: reasoningProfile.id,
				carrier: replayCarrier,
			},
		});
		const snapshot = (messages: unknown, body?: unknown) =>
			this.replayStatus.record(
				run.replay(replaySnapshot(policy, replayPreflight, replayDecision, !!conversationId, messages, body))
			);
		if (replayDecision.failLocalReason) {
			snapshot(replayPreflight.messages);
			logWarn(this.output, sanitizeForLog(replayDecision.failLocalReason, 600));
			throw new Error(replayDecision.failLocalReason);
		}
		const requestMessages = replayDecision.allowThinkingRoundTrip ? replayPreflight.messages : anthropicMessages;
		let finish: ReturnType<ReplayDiagnostics["record"]> | undefined;
		const pendingThinkingTurn =
			replayDecision.allowThinkingRoundTrip && (!signed || !!conversationId)
				? thinkingReplayStore.beginTurn({
						modelId: model.id,
						profileId: reasoningProfile.id,
						transport: reasoningProfile.transport,
						replayScopeKey,
						...(replayPreflight.capturePrefix ?? anthropicReplayPrefix(anthropicMessages)),
						continuation: replayPreflight.continuation,
						bindCompaction: captureAssistantMessages
							? prepareMessagesBinding(requestMessages, signed ? requestBody : undefined)
							: undefined,
						captureAssistantMessages,
						carrier: replayCarrier,
					})
				: undefined;
		let anthropicApi: AnthropicApi;
		try {
			const suppressResponseThinking = thinkingMode === "disabled" || policy.reasoningSupported === false;
			anthropicApi = new AnthropicApi({
				requireSignedThinking: signed,
				thinkingReplayStore: pendingThinkingTurn ? thinkingReplayStore : undefined,
				pendingThinkingTurn,
				emitThinkingParts: !suppressResponseThinking,
			});
			if (replayDecision.allowThinkingRoundTrip)
				requestBody.messages = signed ? requestMessages : groupToolResults(requestMessages);
			// Place breakpoints on the final wire layout, after replay and parallel result grouping.
			const { body, requestedTtl } = preparePromptCaching(
				requestBody,
				getGenStudioConfiguration(vscode.workspace).get("claudePromptCacheTtl")
			);
			requestBody = body;
			if (requestedTtl) run.requestedCacheTtl(requestedTtl);
			if (requestedTtl === "1h") {
				headers["anthropic-beta"] = [headers["anthropic-beta"], "extended-cache-ttl-2025-04-11"]
					.filter(Boolean)
					.join(",");
			}
			if (suppressResponseThinking) {
				applyReasoningRequestControls(requestBody as unknown as Record<string, unknown>, reasoningProfile, {
					thinkingMode: "disabled",
				});
			}
			const replayPreservationControls = buildReplayPreservationRequestControls({
				allowThinkingRoundTrip: replayDecision.allowThinkingRoundTrip,
				profile: reasoningProfile,
				configuredThinkingMode: modelConfiguration.thinkingMode,
			});
			if (replayPreservationControls) {
				applyReasoningRequestControls(requestBody as unknown as Record<string, unknown>, reasoningProfile, {
					...replayPreservationControls,
				});
			}
			if (policy.reasoningSupported === false)
				removeReasoningOptions(requestBody as unknown as Record<string, unknown>);
			const thinkingSummary = summarizeAnthropicThinkingMessages(requestMessages);
			const requestInitiator = (options as { requestInitiator?: unknown }).requestInitiator;
			const thinkingDisabled = requestBodyHasDisabledThinking(requestBody as unknown as Record<string, unknown>);
			if (thinkingDisabled) {
				logInfo(
					this.output,
					`Thinking disabled for request model=${sanitizeForLog(model.id, 120)} source=${diagnostic.source}`
				);
			}
			logDebug(
				this.output,
				`Thinking guard model=${sanitizeForLog(model.id, 120)} vscode=${sanitizeForLog(vscode.version, 40)} ` +
					`app=${sanitizeForLog(vscode.env.appName, 80)} transport=Anthropic ` +
					`requestInitiator=${sanitizeForLog(String(requestInitiator ?? ""), 120)} ` +
					`hasThinkingPartApi=${hasThinkingPartApi()} ` +
					`reasoningProfile=${sanitizeForLog(reasoningProfile.id, 120)} ` +
					`reasoningDialect=${sanitizeForLog(reasoningProfile.currentTurnControl.kind, 120)} ` +
					`replayCarrier=${sanitizeForLog(reasoningProfile.replayCarrier, 120)} ` +
					`forceDisable=${forceDisableThinking} ` +
					`profileDefaultThinkingMode=${sanitizeForLog(String(defaultRequestThinkingMode ?? ""), 40)} ` +
					`roundTripOptIn=${userOptedIntoRoundTrip} ` +
					`roundTripAllowed=${replayDecision.allowThinkingRoundTrip} ` +
					`roundTripReplayed=${replayPreflight.replayedCount} ` +
					`roundTripObservedEmpty=${replayPreflight.observedWithoutReplayPayloadCount} ` +
					`roundTripMissing=${replayPreflight.missingCallIds.length} ` +
					`roundTripConflicts=${replayPreflight.conflictingCallIds.length} ` +
					`roundTripMissingAssistantMessages=${replayPreflight.missingAssistantMessageIndexes.length} ` +
					`roundTripConflictingAssistantMessages=${replayPreflight.conflictingAssistantMessageIndexes.length} ` +
					`thinkingDisabled=${thinkingDisabled} ` +
					`thinkingSource=${diagnostic.source} ` +
					`assistantToolCalls=${thinkingSummary.assistantToolCallCount} ` +
					`assistantReasoning=${thinkingSummary.assistantReasoningCount} ` +
					`assistantToolCallsMissingReasoning=${thinkingSummary.assistantToolCallMissingReasoningCount}`
			);
			finish = snapshot(requestBody.messages, requestBody);
			run.cacheRequest(describeCacheRequest(requestBody, headers["session-id"] !== undefined));
			anthropicApi.startTiming();
			const response = await this.postJsonWithRetry(run, endpoint, headers, requestBody, token);
			if (!response.body) {
				throw new Error("No response body from Anthropic API");
			}
			await anthropicApi.processStreamingResponse(response.body, progress, token);
			const complete = anthropicApi.responseComplete && !run.outputLimited;
			if (!complete) run.incomplete();
			else if (!token.isCancellationRequested && cache === this.messagesCache) {
				const usage = run.wire?.usage;
				// Archive and SecretStorage latency must not delay the next tool call.
				// The report commands await the archive queue before taking a snapshot.
				void cache
					.observe(
						{
							scopeKey: replayScopeKey,
							body: requestBody,
							start: run.attemptStartedAt,
							end: Date.now(),
							requestedTtl,
							read: cacheRead(usage?.cachedTokens),
						},
						// A mode change can outrun the async replay-store reconfiguration.
						!this.archive || getThinkingReplayStoreMode() === "memory" ? undefined : this.archive
					)
					.then((observation) => {
						if (cache !== this.messagesCache) return;
						run.promptCache(observation);
						logInfo(
							this.output,
							"Prompt cache " +
								JSON.stringify({
									id: run.id,
									requestedTtl,
									...observation,
									readTokens: usage?.cachedTokens,
									writeTokens: usage?.cacheWriteTokens,
									write5mTokens: usage?.cacheWrite5mTokens,
									write1hTokens: usage?.cacheWrite1hTokens,
								})
						);
					})
					.catch(() => {});
			}
			finish(token.isCancellationRequested ? "cancelled" : complete ? "completed" : "incomplete");
		} catch (error) {
			finish?.(token.isCancellationRequested ? "cancelled" : "failed");
			throw error;
		} finally {
			// Also release a pending turn if request preparation, transport or body validation failed.
			if (pendingThinkingTurn) thinkingReplayStore.abort(pendingThinkingTurn.turnId);
		}
		logInfo(
			this.output,
			`Response body model=${sanitizeForLog(anthropicApi.lastResponseModel ?? "<absent>", 120)} ` +
				`requestedModel=${sanitizeForLog(model.id, 120)}`
		);
		return anthropicApi.lastUsage;
	}

	private async runVertexRequest(
		model: LanguageModelChatInformation,
		messages: readonly LanguageModelChatRequestMessage[],
		options: ProvideLanguageModelChatResponseOptions,
		progress: Progress<vscode.LanguageModelResponsePart>,
		token: CancellationToken,
		apiKey: string,
		genStudioModel: GenStudioModelInfo | undefined,
		policy: ResolvedModelPolicy,
		run: RequestRun
	): Promise<TokenUsage | undefined> {
		const { route, profile } = policy;
		const {
			endpoint,
			headers,
			store: thinkingReplayStore,
			replayScopeKey,
			conversationId,
		} = this.requestContext(policy, apiKey, options);
		let api = new VertexApi();
		const visible = api.visibleHistory(messages, policy.imageInput);
		const enabled = policy.reasoningSupported !== false && profile.replayCarrier === "vertex_parts";
		await thinkingReplayStore.prune();
		const replay = nativeReplay(
			vertexCodec,
			thinkingReplayStore,
			visible,
			model.id,
			profile.id,
			replayScopeKey,
			enabled
		);
		let finish: ReturnType<ReplayDiagnostics["record"]> | undefined;
		try {
			const requireSignature = enabled && isNativeGeminiModel(model.id);
			const native = vertexContents(visible, replay.lookup, requireSignature);
			const original = api.prepareRequestBody(
				{ ...native, generationConfig: { maxOutputTokens: policy.budget.maxOutputTokens } },
				genStudioModel,
				options,
				policy.providerMaxOutput ?? resolveProviderMaxOutputTokens(genStudioModel, model.maxOutputTokens),
				policy.reasoningSupported === false ? "" : model.id
			);
			const config = createRetryConfig();
			const budget = config.enabled ? (config.max_attempts ?? 1) : 1;
			// WORKAROUND(gemini-empty-text): Keep the retry and any later skips
			// scoped to GenStudio Cloud. See retryWithoutEmptyTextSignatures.
			const cloudRetry = isGenStudioCloudRoute(route) && budget > 1;
			const prepared = this.rejectedEmptySignatures.prepare(
				cloudRetry && enabled && conversationId ? replayScopeKey : undefined,
				original,
				replay.snapshot()
			);
			const { snapshot } = prepared;
			let body = prepared.body;
			let rejected: { message: number; part: number } | undefined;
			finish = this.replayStatus.record(run.replay(snapshot));
			api.startTiming();
			let response: Response;
			try {
				response = await this.postJsonWithRetry(run, endpoint, headers, body, token);
			} catch (error) {
				if (!(error instanceof HttpError) || !cloudRetry || token.isCancellationRequested || run.attemptCount >= budget)
					throw error;
				const retry = retryWithoutEmptyTextSignatures(body, error.status, error.body, snapshot);
				if (!retry) throw error;
				logWarn(this.output, "Gemini rejected empty text. Retrying without optional empty text signatures.");
				finish("failed");
				finish = this.replayStatus.record(run.replay(retry.snapshot));
				body = retry.body;
				rejected = retry.rejected;
				response = await this.postJsonWithRetry(run, endpoint, headers, body, token, "empty_text_retry");
			}

			const maxOutputTokens = body.generationConfig?.maxOutputTokens ?? 0;
			let long: LongDecode | undefined;
			if (
				supportsVertexLongDecode(model.id) &&
				maxOutputTokens > GEMINI_STREAM_LIMIT &&
				maxOutputTokens === policy.budget.maxOutputTokens
			) {
				const config = createRetryConfig();
				const attempts = config.max_attempts ?? 1;
				long = {
					maxOutputTokens,
					retries: config.enabled && Number.isSafeInteger(attempts) ? Math.min(2, Math.max(0, attempts - 1)) : 0,
					resume: async (continuationToken, interrupted) => {
						if (interrupted) run.failedAttempt(new StreamParseError("Interrupted Gemini stream."));
						// Preserve the accepted request, including any empty-text workaround.
						// A continuation token is opaque and must never enter replay storage.
						const next = continuationToken ? { ...body, continuationToken } : body;
						const reply = await this.postJsonWithRetry(
							run,
							endpoint,
							headers,
							next,
							token,
							interrupted ? "resume" : "continuation"
						);
						if (!reply.body) throw new StreamParseError("Missing Gemini continuation stream.");
						return reply.body;
					},
				};
			}
			const settings = getGenStudioConfiguration(vscode.workspace);
			const mode = settings.get<string>("gemini.signatureRetry", "safe");
			const delay = settings.get<number>("gemini.toolBufferMs", 0);
			const eligible = !!body.tools?.length && requireSignature;
			let prefix: string | undefined;
			for (;;) {
				const stream = response.body;
				if (!stream) throw new StreamParseError("Missing Gemini stream.");
				const gate = new VertexOutputGate(progress, token, {
					bufferMs:
						eligible &&
						!long &&
						!run.signatureRetried &&
						mode !== "off" &&
						run.attemptCount < budget &&
						[1000, 2000].includes(delay)
							? delay
							: 0,
					replayPrefix: prefix,
					onFlushError: () => stopSse(stream),
				});
				try {
					await api.processStreamingResponse(stream, gate, token, requireSignature, long);
					run.parsedGemini(api.output);
					if (run.signatureRetried && !api.responseComplete) throw new StreamParseError("Incomplete Gemini retry.");
					gate.complete();
					break;
				} catch (error) {
					run.parsedGemini(api.output);
					if (!(error instanceof GeminiSignatureError)) throw error;
					const wire = run.wire;
					const sent = gate.retryPrefix();
					const reason = signatureRetryDecision({
						run,
						wire,
						prefix: sent,
						eligible,
						long: !!long,
						cancelled: token.isCancellationRequested,
						enabled: !!config.enabled,
						mode,
						budget,
					});
					run.decision(reason);
					if (reason !== "retry" && reason !== "retry_matching_prefix") throw error;
					prefix = sent;
					run.failedAttempt(error);
				} finally {
					gate.dispose();
				}
				if (token.isCancellationRequested) throw new vscode.CancellationError();
				api = new VertexApi();
				api.startTiming();
				response = await this.postJsonWithRetry(run, endpoint, headers, body, token, "signature_retry");
			}
			if (!api.responseComplete) run.incomplete();
			if (token.isCancellationRequested) throw new vscode.CancellationError();
			// Without a host session ID only randomly keyed tool calls are safe
			// to match. Their scope is process-local and never written to disk.
			if (api.responseComplete && (conversationId || api.output.some((o) => o.callId))) await replay.commit(api.output);
			// HTTP 200 alone is insufficient. A cancelled or truncated retry must not change future requests.
			if (rejected && api.responseComplete && !token.isCancellationRequested) prepared.confirm?.(rejected);
			finish(api.responseComplete ? "completed" : "incomplete");
			return api.lastUsage;
		} catch (error) {
			const bridge = this.bridgeCalls.get(run);
			if (
				error instanceof GeminiHistorySignatureError &&
				bridge &&
				!token.isCancellationRequested &&
				run.attemptCount === 0
			) {
				this.bridgeRetries.checkGeminiHistory(
					bridge.group,
					endpoint,
					headers,
					visible,
					options.tools,
					run.id,
					error.message
				);
			}
			// Missing mandatory tool signatures stop serialization before the
			// normal replay report is created. Keep the diagnostic on that turn.
			if (!finish && error instanceof GeminiHistorySignatureError)
				finish = this.replayStatus.record(run.replay(replay.snapshot()));
			finish?.(token.isCancellationRequested ? "cancelled" : "failed");
			throw error;
		} finally {
			replay.abort();
		}
	}

	private fireUsage(model: LanguageModelChatInformation, route: ModelRoute, usage: TokenUsage | undefined): void {
		if (!usage) {
			return;
		}
		this._onDidConsumeUsage.fire({
			modelId: model.id,
			transport: route.transport,
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			cachedTokens: usage.cachedTokens,
			cacheWriteTokens: usage.cacheWriteTokens,
			ttftMs: usage.ttftMs,
			timestamp: Date.now(),
		});
	}

	private requestUrl(route: ModelRoute, modelId: string): string {
		const baseUrl = normalizeBaseUrl(route.baseUrl);
		if (route.transport === "responses") return baseUrl + "/responses";
		if (route.transport === "anthropic") {
			return `${baseUrl}/v1/messages`;
		}
		if (route.transport === "vertex") {
			return `${baseUrl}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
		}
		return `${baseUrl}/chat/completions`;
	}

	private requestHeaders(route: ModelRoute, apiKey: string): Record<string, string> {
		if (route.transport === "anthropic") {
			return {
				"Content-Type": "application/json",
				"User-Agent": this.userAgent,
				Authorization: `Bearer ${apiKey}`,
				"x-api-key": apiKey,
				"anthropic-version": "2023-06-01",
			};
		}
		return {
			"Content-Type": "application/json",
			"User-Agent": this.userAgent,
			Authorization: `Bearer ${apiKey}`,
		};
	}

	private async postJsonWithRetry(
		run: RequestRun,
		url: string,
		headers: Record<string, string>,
		body: unknown,
		token: CancellationToken,
		trigger: "initial" | "signature_retry" | "empty_text_retry" | "continuation" | "resume" = "initial"
	): Promise<Response> {
		// Build once. Backoff must not regenerate a tool id, update timestamps or
		// re-run SDK conversion on already accepted tool results.
		const payload = JSON.stringify(body);
		const bridge = this.bridgeCalls.get(run);
		if (bridge && trigger === "initial") {
			bridge.key = this.bridgeRetries.key(bridge.group, url, headers, payload);
			if (bridge.key) this.bridgeRetries.check(bridge.key);
		}
		const retry = createRetryConfig();
		if (trigger === "signature_retry") retry.enabled = false;
		if (trigger === "empty_text_retry") retry.max_attempts = Math.max(1, (retry.max_attempts ?? 1) - run.attemptCount);
		return executeWithRetry(
			async (attempt) => {
				if (token.isCancellationRequested) throw new vscode.CancellationError();
				run.begin(attempt > 1 ? "transport_retry" : trigger);
				try {
					const started = Date.now();
					logDebug(this.output, `POST ${safeEndpointLabel(url)} attempt=${attempt}`);
					const response = await fetchWithCancellation(
						url,
						{
							method: "POST",
							redirect: "error",
							headers,
							body: payload,
						},
						token
					);
					// Info level so users can always self-serve the gateway trace id
					// (returned on every response via the traceresponse header).
					const traceContext = formatGatewayTraceContext(response.headers);
					const stream = run.headers(response.status, response.headers);
					if (stream && response.body) observeSse(response.body, stream);
					logInfo(
						this.output,
						`POST ${safeEndpointLabel(url)} id=${run.id} attempt=${run.attemptCount} status=${response.status} elapsedMs=${Date.now() - started}` +
							(traceContext ? ` ${traceContext}` : "")
					);
					if (!response.ok) {
						// A continuation error can echo the opaque token.
						throw await readHttpErrorResponse(response, trigger === "continuation" || trigger === "resume");
					}
					return response;
				} catch (error) {
					run.failedAttempt(error, token.isCancellationRequested || error instanceof vscode.CancellationError);
					throw error;
				}
			},
			retry,
			token,
			this.output,
			(decision) => run.transportDecision(decision),
			run.isTitle ? "silent" : "notification"
		);
	}

	private createTestRequestBody(
		modelId: string,
		transport: ModelRoute["transport"],
		reasoningSupported = true
	): unknown {
		const prompt = "Reply with OK.";
		if (transport === "responses")
			return { model: modelId, input: prompt, store: false, stream: true, max_output_tokens: 128 };
		if (transport === "anthropic") {
			return {
				model: modelId,
				messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
				stream: true,
				max_tokens: 16,
			};
		}
		if (transport === "vertex") {
			const thinkingLevel = reasoningSupported ? vertexAutomaticEffort(modelId)?.toUpperCase() : undefined;
			return {
				contents: [{ role: "user", parts: [{ text: prompt }] }],
				// Gemini counts thinking against this limit even for a short reply.
				generationConfig: { maxOutputTokens: 512, ...(thinkingLevel && { thinkingConfig: { thinkingLevel } }) },
			};
		}
		return {
			model: modelId,
			messages: [{ role: "user", content: prompt }],
			stream: true,
			max_tokens: 16,
		};
	}

	private async applyRequestDelay(token: CancellationToken): Promise<void> {
		const config = getGenStudioConfiguration(vscode.workspace);
		const delayMs = config.get<number>("delay", 0);
		if (delayMs > 0 && this._lastRequestTime !== null) {
			const elapsed = Date.now() - this._lastRequestTime;
			if (elapsed < delayMs) {
				await cancellableDelay(delayMs - elapsed, token);
			}
		}
	}

	async refreshProviderGroupsWithProgress(): Promise<void> {
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: vscode.l10n.t("GenStudio: Refreshing available models…"),
				cancellable: true,
			},
			async (_progress, token) => {
				await this.refreshProviderGroups(token);
			}
		);
	}

	private async refreshProviderGroups(token: CancellationToken): Promise<void> {
		const groups = [...this._providerGroups.values()];
		if (groups.length === 0) {
			throw new Error("No GenStudio provider group is available. Add one in VS Code Manage Models.");
		}
		this.cancelAllModelDiscoveries();
		this._cacheByKey.clear();
		this._modelDiscoveryFailures.clear();
		this._cacheGeneration++;
		const cancellation = token.onCancellationRequested(() => this.cancelAllModelDiscoveries());
		try {
			const uniqueGroups = new Map(groups.map((group) => [group.cacheKey, group]));
			await Promise.all(
				[...uniqueGroups.values()].map((group) =>
					this.waitForDiscovery(
						this.startModelDiscovery(group.apiKey, group.cacheKey, true, group.profile).promise,
						token
					)
				)
			);
		} finally {
			cancellation.dispose();
		}
	}

	private registerProviderCredential(apiKey: string, cacheKey: string, profile?: ProviderProfile): ProviderGroupState {
		const existing = this._providerGroups.get(cacheKey);
		if (existing) {
			if (existing.apiKey !== apiKey) {
				throw new Error("GenStudio credential cache identity collision");
			}
			return existing;
		}
		// VS Code keeps the real provider-group name on its side of the extension
		// host boundary. Use deterministic local labels only for diagnostics and
		// extension-owned commands; model identity remains VS Code group-scoped.
		const ordinal = this._providerGroups.size + 1;
		const group = {
			...(profile ? { profile } : {}),
			name: profile?.displayName ?? vscode.l10n.t("Provider configuration {0}", ordinal),
			apiKey,
			cacheKey,
		};
		this._providerGroups.set(cacheKey, group);
		return group;
	}

	private staleModelInformation(entry: ModelCacheEntry) {
		return (
			!this.isCacheFresh(entry) ||
			this._modelDiscoveryFailures.has(entry.key) ||
			this._cacheByKey.get(entry.key) !== entry
		);
	}
	private isCacheFresh(entry: ModelCacheEntry): boolean {
		const ttl = this.getCacheTtlMs();
		return ttl > 0 && Date.now() - entry.fetchedAt < ttl;
	}

	private activeDiscoveryFailure(key: string): ModelDiscoveryFailure | undefined {
		const failure = this._modelDiscoveryFailures.get(key);
		return failure && failure.retryAt > Date.now() ? failure : undefined;
	}

	private recordDiscoveryFailure(key: string, err: unknown): boolean {
		const categorized = categorizeError(err);
		const category = categorized?.category ?? "unknown";
		const previous = this._modelDiscoveryFailures.get(key);
		const failureCount = previous?.category === category ? previous.failureCount + 1 : 1;
		const failedAt = Date.now();
		const retryAt = this.discoveryRetryAt(err, category, failureCount, failedAt);
		const error = this.discoveryErrorForUser(err, category);
		const next: ModelDiscoveryFailure = { error, category, failedAt, retryAt, failureCount };
		this._modelDiscoveryFailures.set(key, next);
		this.scheduleModelDiscoveryRetry(key, retryAt);
		logError(
			this.output,
			`Model discovery failed category=${category} retry=${
				Number.isFinite(retryAt) ? `in ${Math.max(0, retryAt - failedAt)}ms` : "after credential change"
			}: ${sanitizeForLog(error.message)}`
		);
		return (
			!previous ||
			previous.category !== next.category ||
			previous.error.message !== next.error.message ||
			previous.retryAt !== next.retryAt
		);
	}

	private discoveryRetryAt(err: unknown, category: ErrorCategory, failureCount: number, failedAt: number): number {
		if (category === "auth") {
			return Number.POSITIVE_INFINITY;
		}
		if (category === "rate-limit" && err instanceof HttpError && err.retryAfterMs !== undefined) {
			return failedAt + Math.max(1000, err.retryAfterMs);
		}
		if (category === "unknown" || category === "model-not-found" || category === "quota") {
			return failedAt + DISCOVERY_PROTOCOL_BACKOFF_MS;
		}
		const exponential = Math.min(
			DISCOVERY_FAILURE_BACKOFF_MAX_MS,
			DISCOVERY_FAILURE_BACKOFF_BASE_MS * 2 ** Math.max(0, failureCount - 1)
		);
		const jittered = Math.max(1000, Math.floor(exponential * (0.9 + Math.random() * 0.2)));
		return failedAt + jittered;
	}

	private discoveryErrorForUser(err: unknown, category: ErrorCategory): Error {
		if (category === "auth") {
			return new Error(
				"GenStudio rejected this provider-group API key. Open VS Code Manage Models and use Update API Key."
			);
		}
		return err instanceof Error ? err : new Error(String(err));
	}

	private waitForDiscovery<T>(promise: Promise<T>, token: CancellationToken): Promise<T> {
		if (token.isCancellationRequested) {
			return Promise.reject(new vscode.CancellationError());
		}
		return new Promise<T>((resolve, reject) => {
			let cancellation: vscode.Disposable = { dispose: () => undefined };
			cancellation = token.onCancellationRequested(() => {
				cancellation.dispose();
				reject(new vscode.CancellationError());
			});
			promise.then(
				(value) => {
					cancellation.dispose();
					resolve(value);
				},
				(err) => {
					cancellation.dispose();
					reject(err);
				}
			);
		});
	}

	private cancelModelDiscovery(key: string): void {
		this.clearModelDiscoveryRetry(key);
		const operation = this._modelDiscoveryOperations.get(key);
		if (!operation) {
			return;
		}
		this._modelDiscoveryOperations.delete(key);
		operation.cancellation.cancel();
		operation.cancellation.dispose();
	}

	private scheduleModelDiscoveryRetry(key: string, retryAt: number): void {
		this.clearModelDiscoveryRetry(key);
		if (!Number.isFinite(retryAt)) {
			return;
		}
		const timer = setTimeout(
			() => {
				this._modelDiscoveryRetryTimers.delete(key);
				const failure = this._modelDiscoveryFailures.get(key);
				if (!failure) {
					return;
				}
				if (failure.retryAt > Date.now()) {
					this.scheduleModelDiscoveryRetry(key, failure.retryAt);
					return;
				}
				const group = this._providerGroups.get(key);
				if (group) {
					this.ensureBackgroundDiscovery(group.apiKey, key, group.profile);
				}
			},
			Math.min(2_147_483_647, Math.max(0, retryAt - Date.now()))
		);
		(timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
		this._modelDiscoveryRetryTimers.set(key, timer);
	}

	private clearModelDiscoveryRetry(key: string): void {
		const timer = this._modelDiscoveryRetryTimers.get(key);
		if (timer) {
			clearTimeout(timer);
			this._modelDiscoveryRetryTimers.delete(key);
		}
	}

	private cancelAllModelDiscoveries(): void {
		for (const key of [...this._modelDiscoveryOperations.keys()]) {
			this.cancelModelDiscovery(key);
		}
		for (const key of [...this._modelDiscoveryRetryTimers.keys()]) {
			this.clearModelDiscoveryRetry(key);
		}
	}

	private cacheEntrySignature(entry: ModelCacheEntry): string {
		return JSON.stringify(
			entry.infos.map((info) => ({
				id: info.id,
				name: info.name,
				tooltip: info.tooltip,
				detail: info.detail,
				family: info.family,
				version: info.version,
				maxInputTokens: info.maxInputTokens,
				maxOutputTokens: info.maxOutputTokens,
				capabilities: info.capabilities,
				route: entry.policies?.get(info.id)?.route,
			}))
		);
	}

	private rebuildCacheEntry(previous: ModelCacheEntry, key: string, profile?: ProviderProfile): ModelCacheEntry {
		const rebuilt: ModelCacheEntry = {
			key,
			...this.resolveModels(previous.rawModels ?? previous.models, profile),
			discoveryStats: previous.discoveryStats,
			fetchedAt: previous.fetchedAt,
			signature: "",
		};
		rebuilt.signature = this.cacheEntrySignature(rebuilt);
		return rebuilt;
	}

	private uniqueProviderGroupCaches(): ModelCacheEntry[] {
		const caches = new Map<string, ModelCacheEntry>();
		for (const group of this._providerGroups.values()) {
			const cache = this._lastGoodCacheByKey.get(group.cacheKey);
			if (cache) {
				caches.set(group.cacheKey, cache);
			}
		}
		return [...caches.values()];
	}

	private sumDiscoveryStats(caches: readonly ModelCacheEntry[]): ModelDiscoveryStats | undefined {
		if (caches.length === 0) {
			return undefined;
		}
		const total: ModelDiscoveryStats = {
			rawModelCount: 0,
			chatModelCount: 0,
			nonChatModelCount: 0,
			unknownModelTypeCount: 0,
			malformedModelCount: 0,
			duplicateModelCount: 0,
			liveOutputLimitCount: 0,
		};
		for (const cache of caches) {
			for (const key of Object.keys(total) as (keyof ModelDiscoveryStats)[]) {
				total[key] += cache.discoveryStats[key];
			}
		}
		return total;
	}

	private resolveCacheKey(apiKey: string, profile?: ProviderProfile): string {
		const baseKey = this.buildCacheKey(apiKey, profile);
		let keysByCredential = this._resolvedCacheKeysByBase.get(baseKey);
		if (!keysByCredential) {
			keysByCredential = new Map<string, string>();
			this._resolvedCacheKeysByBase.set(baseKey, keysByCredential);
		}
		const existing = keysByCredential.get(apiKey);
		if (existing) {
			return existing;
		}
		const resolved = keysByCredential.size === 0 ? baseKey : `${baseKey}|collision:${keysByCredential.size + 1}`;
		keysByCredential.set(apiKey, resolved);
		return resolved;
	}

	private buildCacheKey(apiKey: string, profile?: ProviderProfile): string {
		const cfg = getGenStudioConfiguration(vscode.workspace);
		const routeConfig = JSON.stringify(cfg.get<ModelRouteConfig[]>("modelRoutes", []));
		const imageConfig = JSON.stringify({
			enable: cfg.get<string[]>("imageInputModels", []),
			disable: cfg.get<string[]>("disableImageInputModels", []),
		});
		const thinkingConfig = JSON.stringify({
			longDecodeMaxTokens: cfg.get<number>("gemini.longDecodeMaxTokens", 0),
			disabled: cfg.get("disableThinkingForModels", []),
			explicit: cfg.inspect?.("disableThinkingForModels"),
			currentRule: vscode.workspace.getConfiguration("genstudio").inspect?.("disableThinkingForModels"),
			restored: this.legacyThinking?.restoredModels(),
			replay: cfg.get("enableThinkingRoundTripForModels", []),
		});
		const toolConfig = JSON.stringify({
			enable: cfg.get<string[]>("toolCallingModels", []),
			disable: cfg.get<string[]>("disableToolCallingModels", []),
		});
		return [
			JSON.stringify(profile ?? this.defaultProfile()),
			hashString(apiKey),
			hashString(routeConfig),
			hashString(imageConfig),
			hashString(toolConfig),
			hashString(thinkingConfig),
		].join("|");
	}

	private getModelDiscoveryUrl(): string {
		return this.defaultProfile().discovery;
	}

	private getCacheTtlMs(): number {
		return Math.max(
			0,
			getGenStudioConfiguration(vscode.workspace).get<number>("modelCacheTtlMs", DEFAULT_CACHE_TTL_MS)
		);
	}

	private getRouteConfigs(profile?: ProviderProfile): ModelRouteConfig[] {
		if (profile) return [...(profile.routes ?? [])];
		return parseModelRouteConfigs(getGenStudioConfiguration(vscode.workspace).get<unknown>("modelRoutes", []));
	}
}
