import type { GenStudioModelInfo, ModelRoute, ModelTransport } from "./types";
import { resolveReasoningDialectProfile } from "./reasoningDialect";
import { computeLanguageModelTokenBudget, PRACTICAL_MAX_OUTPUT_TOKENS, computeQwen4ChatBudget } from "./tokenBudget";
import { isNativeGeminiModel, vertexMaxOutputTokens, vertexOutputBudget } from "./vertex/vertexOptions";
import { isGenStudioCloudRoute } from "./verifiedReplay";
import { cloudAgentDefaults } from "./modelDefaults";
import {
	DEFAULT_DISABLE_THINKING_PATTERNS,
	shouldDisableThinking,
	shouldEnableThinkingRoundTrip,
} from "./thinkingMode";
import {
	getDefaultRequestThinkingMode,
	shouldHonorThinkingRoundTripForProfile,
	shouldRequireThinkingReplayByProfile,
} from "./thinkingPolicy";
import {
	resolveImageInputDecision,
	resolveToolCallingCapabilityDecision,
	type ToolCallingCapabilityConfig,
	type ImageInputCapabilityConfig,
} from "./modelCapabilities";
import type { ThinkingDiagnostic } from "./requestDiagnostics";
import type { GenStudioModelConfiguration } from "./modelConfiguration";

export interface PolicySettings {
	tools: ToolCallingCapabilityConfig;
	images: ImageInputCapabilityConfig;
	disabled: readonly string[];
	enabledReplay: readonly string[];
	explicitDisable: boolean;
	disableRule?: Pick<ThinkingDiagnostic, "scope" | "pattern"> & { source: "infiniai" | "genstudio" };
	restored?: boolean;
	longDecodeMaxTokens?: number;
}

function outputLimit(model: GenStudioModelInfo) {
	return model.max_output_length ?? model.max_tokens ?? model.maxOutputTokens;
}

// The catalog and picker can describe the default. The request may still have
// a per-model selection, so both paths must apply exactly the same rules.
export function resolveReplayControls(
	policy: Pick<ResolvedModelPolicy, "profile" | "settings" | "id" | "reasoningSupported">,
	configuredThinkingMode?: GenStudioModelConfiguration["thinkingMode"]
) {
	const { id, profile, settings } = policy;
	const mode = { profile, configuredThinkingMode };
	const defaultRequestThinkingMode = getDefaultRequestThinkingMode(mode);
	const profileDefaultDisablesThinking = defaultRequestThinkingMode === "disabled";
	const explicit =
		(profile.canDisableThinking && settings.explicitDisable) ||
		(profile.replayRisk === "anthropic-signed-best-effort" &&
			(settings.explicitDisable || configuredThinkingMode === "disabled"));
	// An explicit, replay-backed route default takes precedence over built-in
	// family guards only. User and workspace patterns still win via explicit.
	const replayDefault = profile.defaultRequestThinkingMode === "enabled" && profile.replayRequiredByDefault;
	// A stale disable pattern cannot turn off a model's mandatory preserved thinking.
	const guard =
		replayDefault || profile.preservationControl.kind === "always-preserved"
			? undefined
			: settings.disabled.find((pattern) => shouldDisableThinking(id, [pattern]));
	const forceDisableThinking = explicit || !!guard;
	const effectiveForceDisableThinking = forceDisableThinking || profileDefaultDisablesThinking;
	const userOptedIntoRoundTrip =
		!explicit &&
		shouldEnableThinkingRoundTrip(id, settings.enabledReplay) &&
		shouldHonorThinkingRoundTripForProfile(mode);
	const replayRequiredByProfile = shouldRequireThinkingReplayByProfile({
		...mode,
		forceDisableThinking: effectiveForceDisableThinking,
	});
	const enabled = userOptedIntoRoundTrip || replayRequiredByProfile;
	const disabled =
		profile.canDisableThinking &&
		(configuredThinkingMode === "disabled" || (effectiveForceDisableThinking && !enabled));
	// "enabled" above describes saving and replaying history. Some providers
	// decide whether to think themselves, even when replay is enabled.
	const thinkingMode: GenStudioModelConfiguration["thinkingMode"] = disabled
		? "disabled"
		: profile.canEnableThinking &&
			  (enabled || configuredThinkingMode === "enabled" || defaultRequestThinkingMode === "enabled")
			? "enabled"
			: undefined;
	let diagnostic: ThinkingDiagnostic = {
		effective: thinkingMode ?? (profile.defaultThinking === "forced" ? "enabled" : "auto"),
		source: "profile",
	};
	if (policy.reasoningSupported === false) {
		diagnostic = { effective: "disabled", source: "service" };
	} else if (disabled && settings.explicitDisable) {
		diagnostic = { effective: "disabled", ...(settings.disableRule ?? { source: "genstudio" }) };
	} else if (thinkingMode && thinkingMode === configuredThinkingMode) {
		diagnostic = { ...diagnostic, source: "picker" };
	} else if (disabled && guard) {
		diagnostic = { effective: "disabled", source: "builtin", pattern: guard };
	} else if (settings.restored && enabled) {
		diagnostic = { ...diagnostic, source: "restored" };
	} else if (diagnostic.effective === "auto") {
		diagnostic = { ...diagnostic, source: "default" };
	}
	return {
		thinkingMode,
		diagnostic,
		defaultRequestThinkingMode,
		profileDefaultDisablesThinking,
		forceDisableThinking,
		effectiveForceDisableThinking,
		userOptedIntoRoundTrip,
		replayRequiredByProfile,
		enabled,
		disabled,
	};
}

// The same check determines what is offered for restoration and whether a
// saved exception is still valid after changing protocol or deployment.
export function recommendedThinking(policy: ResolvedModelPolicy): ResolvedModelPolicy | undefined {
	if (!policy.hasReplayProfile || !policy.profile.canDisableThinking || !policy.settings.explicitDisable) return;
	const restored = {
		...policy,
		settings: {
			...policy.settings,
			disabled: DEFAULT_DISABLE_THINKING_PATTERNS,
			explicitDisable: false,
			restored: true,
		},
	};
	return resolveReplayControls(restored).enabled ? restored : undefined;
}

export type CapabilityOrigin =
	| ReturnType<typeof resolveToolCallingCapabilityDecision>["source"]
	| "api-protocol"
	| "family"
	| "catalog"
	| "inferred";

export interface ResolvedModelPolicy {
	readonly supportedTransports?: readonly ModelTransport[];
	readonly reasoningSupported?: boolean;
	readonly imageOrigin: CapabilityOrigin;
	readonly toolsOrigin: CapabilityOrigin;
	readonly id: string;
	readonly route: ModelRoute;
	readonly settings: PolicySettings;
	readonly profile: ReturnType<typeof resolveReasoningDialectProfile>;
	readonly tools: ReturnType<typeof resolveToolCallingCapabilityDecision>;
	readonly imageInput: boolean;
	readonly imageSource: ReturnType<typeof resolveImageInputDecision>["source"];
	readonly protocolSource: "user" | "api" | "catalog" | "inferred";
	readonly hasReplayProfile: boolean;
	readonly warnOnChatTools?: boolean;
	readonly promptCacheKey?: boolean;
	readonly contextLength: number;
	readonly contextSource: "api" | "catalog" | "fallback";
	readonly providerMaxOutput?: number;
	readonly qwenLimits?: ReturnType<typeof computeQwen4ChatBudget>["limits"];
	/** A request ceiling. Never subtract it from the input window advertised to VS Code. */
	readonly dynamicChatOutputLimit?: number;
	readonly outputSource: "api" | "catalog" | "fallback";
	readonly budget: ReturnType<typeof computeLanguageModelTokenBudget>;
}

function resolvePolicyImages(
	raw: GenStudioModelInfo,
	model: GenStudioModelInfo,
	config: ImageInputCapabilityConfig,
	protocolFlag: boolean | undefined,
	cloud: boolean,
	verifiedOrigin?: CapabilityOrigin | false
): { image: ReturnType<typeof resolveImageInputDecision>; imageOrigin: CapabilityOrigin } {
	const explicit = resolveImageInputDecision(
		protocolFlag === undefined ? { ...raw, model_type: undefined } : { id: model.id, vision: protocolFlag },
		{ ...config, verifiedPatterns: [] }
	);
	if (explicit.source !== "unknown" || !cloud) {
		const imageOrigin = explicit.source === "api" && protocolFlag !== undefined ? "api-protocol" : explicit.source;
		return { image: explicit, imageOrigin };
	}
	if (verifiedOrigin === false) return { image: explicit, imageOrigin: "unknown" };
	if (verifiedOrigin) return { image: { enabled: true, source: "extension" }, imageOrigin: verifiedOrigin };
	const catalog = resolveImageInputDecision({ ...model, model_type: undefined }, config);
	if (catalog.source !== "unknown") {
		return { image: { enabled: catalog.enabled, source: "extension" }, imageOrigin: "extension" };
	}
	const inferred = resolveImageInputDecision(raw, config);
	return { image: inferred, imageOrigin: inferred.enabled ? "inferred" : "unknown" };
}

// Retain the discovery row separately so that rebuilding after a settings
// change never turns a catalog fallback into a claimed live capability.
export function resolveModelPolicy(
	raw: GenStudioModelInfo,
	model: GenStudioModelInfo,
	route: ModelRoute,
	settings: PolicySettings,
	cloudDeployment = true
): ResolvedModelPolicy {
	// An individual route override can point away from the deployment that
	// produced the catalog. Never transfer public model facts to a private host.
	const cloud = cloudDeployment && isGenStudioCloudRoute(route);
	const metadata = cloud ? model : raw;
	const nativeGemini = route.transport === "vertex" && isNativeGeminiModel(model.id);
	const reportedContext =
		(nativeGemini ? raw.context_length : undefined) ??
		metadata.context_length ??
		(cloud ? inferContextLength(model.id) : undefined) ??
		128000;
	const liveOutput = outputLimit(raw);
	const reportedMaxOutput = nativeGemini ? (liveOutput ?? outputLimit(metadata)) : outputLimit(metadata);
	// Tighten both the service and catalog values without changing discovery
	// data. Only matching live metadata may unlock larger single replies.
	const qwen =
		cloud && raw.id === model.id && model.id === "qwen4-max" && route.transport === "openai"
			? computeQwen4ChatBudget(
					Math.min(raw.context_length ?? reportedContext, reportedContext),
					reportedMaxOutput === undefined ? liveOutput : Math.min(liveOutput ?? reportedMaxOutput, reportedMaxOutput)
				)
			: undefined;
	const contextLength = qwen?.contextLength ?? reportedContext;
	const providerMaxOutput = nativeGemini
		? vertexMaxOutputTokens(model.id, reportedMaxOutput)
		: qwen && (reportedMaxOutput ?? liveOutput) !== undefined
			? qwen.limits.thinking.output
			: reportedMaxOutput;
	const dynamicLimit =
		qwen &&
		raw.context_length === reportedContext &&
		raw.max_output_length !== undefined &&
		raw.max_output_length === reportedMaxOutput
			? qwen.dynamicLimit
			: 0;
	const longDecodeMaxTokens = raw.max_output_length && raw.context_length ? settings.longDecodeMaxTokens : undefined;
	const protocol = raw.protocolCapabilities?.[route.transport];
	const supportedTransports = raw.supportedTransports;
	// The service advertises a partial set. Omitting a protocol must not
	// disable a user's route or a tested capability on that route.
	const reasoningSupported = protocol?.reasoning;

	// A protocol-specific profile supersedes legacy model-wide defaults.
	// Keep live declarations and explicit user overrides on every transport.
	const agent = cloud ? cloudAgentDefaults(model.id) : undefined;
	const useLegacyDefaults = cloud && !agent;
	const toolMetadata = useLegacyDefaults ? metadata : raw;
	const tools = resolveToolCallingCapabilityDecision(
		protocol?.toolCalling === undefined
			? toolMetadata
			: { id: model.id, capabilities: { toolCalling: protocol.toolCalling } },
		useLegacyDefaults ? settings.tools : { ...settings.tools, verifiedPatterns: [] }
	);
	let toolsOrigin: CapabilityOrigin = tools.source;
	if (tools.source === "api" && protocol?.toolCalling !== undefined) toolsOrigin = "api-protocol";
	const fallback = tools.source === "unknown" && agent?.tools.includes(route.transport) ? agent : undefined;
	if (fallback) toolsOrigin = fallback.origin;

	const { image, imageOrigin } = resolvePolicyImages(
		raw,
		model,
		settings.images,
		protocol?.imageInput,
		cloud,
		agent?.imageInput && agent.imageInput.includes(route.transport) && agent.origin
	);

	let dialect = resolveReasoningDialectProfile({ modelId: model.id, transport: route.transport });
	// Promote existing tool-only adapters only for exact, reviewed cloud pairs.
	// Preserve the dialect ID so tool history from an older build still resolves.
	if (
		route.transport === "openai" &&
		agent?.replay?.transport === "openai" &&
		agent.replay.carrier === dialect.replayCarrier &&
		dialect.replayScope === "tool-call-assistant-messages" &&
		dialect.canEnableThinking &&
		(dialect.family === "deepseek" || dialect.family === "mimo" || dialect.family === "qwen")
	) {
		dialect = {
			...dialect,
			defaultThinking: "on",
			defaultRequestThinkingMode: "enabled",
			replayRisk: "reasoning-content-required-for-all-assistant-messages",
			replayScope: agent.replay.scope,
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
		};
	}
	// Only the reviewed cloud Messages route opts out of the DeepSeek V4 guard.
	// A tool result can be followed by a text reply with no thinking block.
	if (
		model.id === "deepseek-v4.1-flash-1017" &&
		route.transport === "anthropic" &&
		agent?.replay?.transport === "anthropic"
	) {
		dialect = {
			...dialect,
			id: "deepseek-v4.1-flash-1017-anthropic",
			defaultThinking: "on",
			defaultRequestThinkingMode: "enabled",
			canEnableThinking: true,
			replayRisk: "reasoning-content-required-after-tool-call",
			replayScope: agent.replay.scope,
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
		};
	}
	// The Messages endpoint returns plain thinking blocks. Do not apply Chat's
	// enable_thinking or preserve_thinking controls on this route.
	if (cloud && model.id === "qwen4-max" && route.transport === "anthropic") {
		dialect = {
			...dialect,
			replayScope: "all-assistant-messages",
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
		};
	}
	// Only Claude 4.x needs an explicit adaptive request. Keep the service's
	// own thinking policy for 5.x. Both may legitimately return no signature.
	if (dialect.family === "claude" && route.transport === "anthropic" && agent?.replay?.transport === "anthropic") {
		const adaptive = model.id.startsWith("claude-opus-4-") || model.id.startsWith("claude-sonnet-4-");
		dialect = {
			...dialect,
			...(adaptive && {
				defaultThinking: "auto",
				defaultRequestThinkingMode: "enabled",
				currentTurnControl: { kind: "anthropic-thinking", enableMode: "adaptive" },
				canEnableThinking: true,
				canDisableThinking: true,
			}),
			id: "claude-anthropic-signed",
			replayRisk: "anthropic-signed-best-effort",
			replayScope: agent.replay.scope,
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
		};
	}
	const profile: typeof dialect =
		reasoningSupported === false
			? {
					...dialect,
					defaultThinking: "off",
					defaultRequestThinkingMode: undefined,
					currentTurnControl: { kind: "none" },
					canDisableThinking: false,
					canEnableThinking: false,
					preservationControl: { kind: "none" },
					replayCarrier: "none",
					replayRisk: "none",
					replayRequiredByDefault: false,
					reasoningEffortControl: "none",
					reasoningEffortLevels: undefined,
					defaultReasoningEffort: undefined,
					chatTitle: undefined,
				}
			: dialect;
	const replay = agent?.replay;
	// Messages can support full replay even if the catalog prefers Chat Completions.
	const fullMessagesReplay =
		cloud &&
		route.transport === "anthropic" &&
		profile.replayScope === "all-assistant-messages" &&
		profile.replayCarrier === "anthropic_thinking_block";
	const hasReplayProfile =
		protocol?.toolCalling !== false &&
		(fullMessagesReplay ||
			(replay?.transport === route.transport &&
				profile.replayScope === replay.scope &&
				profile.replayCarrier === replay.carrier));
	return {
		id: model.id,
		route,
		supportedTransports,
		reasoningSupported,
		toolsOrigin,
		imageOrigin,
		settings,
		profile,
		hasReplayProfile,
		warnOnChatTools: agent?.warnOnChatTools,
		promptCacheKey: route.transport === "responses" && agent?.promptCacheKey === true,
		protocolSource:
			route.source === "user"
				? "user"
				: route.source === "metadata" && (raw.apiMode || supportedTransports?.length)
					? "api"
					: route.source === "heuristic"
						? "inferred"
						: "catalog",
		tools: fallback ? { enabled: true, source: "extension" } : tools,
		imageInput: image.enabled,
		imageSource: image.source,
		contextLength,
		providerMaxOutput,
		...(qwen && { qwenLimits: qwen.limits }),
		...(dynamicLimit > PRACTICAL_MAX_OUTPUT_TOKENS && { dynamicChatOutputLimit: dynamicLimit }),
		contextSource:
			raw.context_length && (!qwen || raw.context_length === contextLength)
				? "api"
				: metadata.context_length
					? "catalog"
					: "fallback",
		outputSource:
			liveOutput && ((!nativeGemini && !qwen) || liveOutput === providerMaxOutput)
				? "api"
				: providerMaxOutput
					? "catalog"
					: "fallback",
		budget: nativeGemini
			? vertexOutputBudget(model.id, contextLength, reportedMaxOutput, longDecodeMaxTokens)
			: (qwen?.budget ?? computeLanguageModelTokenBudget(contextLength, providerMaxOutput)),
	};
}

function lowerIncludes(value: string | undefined, needle: string): boolean {
	return value?.toLowerCase().includes(needle) ?? false;
}

function inferContextLength(modelId: string): number | undefined {
	if (modelId.includes("128k")) return 128000;
	if (modelId.includes("32k")) return 32000;
	if (modelId.includes("16k")) return 16000;
	if (modelId.includes("8k")) return 8000;
	if (modelId.includes("4k")) return 4000;
	if (modelId.includes("qwen3") || modelId.includes("deepseek-v3")) return 128000;
	if (modelId.includes("glm-4.5v")) return 64000;
	if (modelId.includes("glm-4.6v") || modelId.includes("glm-4.5-air") || modelId.includes("glm-4.5")) return 128000;
	if (modelId.includes("glm-4.6") || modelId.includes("glm-4.7")) return 200000;
	if (modelId.includes("glm-5.2")) return 1000000;
	if (modelId.includes("glm-5")) return 198000;
	if (modelId.includes("minimax-m")) return 200000;
	if (
		lowerIncludes(modelId, "kimi-k2.5") ||
		lowerIncludes(modelId, "kimi-k2-instruct") ||
		lowerIncludes(modelId, "kimi-k2-thinking")
	) {
		return 256000;
	}
	return undefined;
}
