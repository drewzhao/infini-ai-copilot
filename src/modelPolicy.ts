import type { GenStudioModelInfo, ModelRoute } from "./types";
import { resolveReasoningDialectProfile } from "./reasoningDialect";
import { computeLanguageModelTokenBudget } from "./tokenBudget";
import { matchesReplayBaseline, replayBaseline } from "./verifiedReplay";
import { shouldDisableThinking, shouldEnableThinkingRoundTrip } from "./thinkingMode";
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
import type { GenStudioModelConfiguration } from "./modelConfiguration";

export interface PolicySettings {
	tools: ToolCallingCapabilityConfig;
	images: ImageInputCapabilityConfig;
	disabled: readonly string[];
	enabledReplay: readonly string[];
	explicitDisable: boolean;
}

function outputLimit(model: GenStudioModelInfo) {
	return model.max_output_length ?? model.max_tokens ?? model.maxOutputTokens;
}

// The catalog and picker can describe the default. The request may still have
// a per-model selection, so both paths must apply exactly the same rules.
export function resolveReplayControls(
	policy: Pick<ResolvedModelPolicy, "profile" | "settings" | "id">,
	configuredThinkingMode?: GenStudioModelConfiguration["thinkingMode"]
) {
	const { id, profile, settings } = policy;
	const mode = { profile, configuredThinkingMode };
	const defaultRequestThinkingMode = getDefaultRequestThinkingMode(mode);
	const profileDefaultDisablesThinking = defaultRequestThinkingMode === "disabled";
	const explicit = profile.canDisableThinking && settings.explicitDisable;
	const forceDisableThinking = explicit || shouldDisableThinking(id, settings.disabled);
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
	return {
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

export interface ResolvedModelPolicy {
	readonly id: string;
	readonly route: ModelRoute;
	readonly settings: PolicySettings;
	readonly profile: ReturnType<typeof resolveReasoningDialectProfile>;
	readonly tools: ReturnType<typeof resolveToolCallingCapabilityDecision>;
	readonly imageInput: boolean;
	readonly imageSource: ReturnType<typeof resolveImageInputDecision>["source"];
	readonly protocolSource: "user" | "verified" | "api" | "catalog" | "inferred";
	readonly verified: boolean;
	readonly contextLength: number;
	readonly contextSource: "api" | "catalog" | "fallback";
	readonly providerMaxOutput?: number;
	readonly outputSource: "api" | "catalog" | "fallback";
	readonly budget: ReturnType<typeof computeLanguageModelTokenBudget>;
}

// Retain the discovery row separately so that rebuilding after a settings
// change never turns a catalog fallback into a claimed live capability.
export function resolveModelPolicy(
	raw: GenStudioModelInfo,
	model: GenStudioModelInfo,
	route: ModelRoute,
	settings: PolicySettings
): ResolvedModelPolicy {
	const contextLength = model.context_length ?? inferContextLength(model.id) ?? 128000;
	const providerMaxOutput = outputLimit(model);
	const liveImages = resolveImageInputDecision(raw, { ...settings.images, verifiedPatterns: [] });
	const fallbackImages = resolveImageInputDecision(model, settings.images);
	const image =
		liveImages.source !== "unknown"
			? liveImages
			: fallbackImages.source === "api"
				? { enabled: fallbackImages.enabled, source: "extension" as const }
				: fallbackImages;
	const profile = resolveReasoningDialectProfile({ modelId: model.id, transport: route.transport });
	const verified =
		route.transport !== "vertex" &&
		matchesReplayBaseline(model.id, route) &&
		profile.replayScope === replayBaseline.scope &&
		profile.replayCarrier === replayBaseline.carriers[route.transport];
	return {
		id: model.id,
		route,
		settings,
		profile,
		verified,
		protocolSource:
			route.source === "user"
				? "user"
				: verified
					? "verified"
					: route.source === "metadata" && raw.apiMode
						? "api"
						: route.source === "heuristic"
							? "inferred"
							: "catalog",
		tools: resolveToolCallingCapabilityDecision(model, settings.tools),
		imageInput: image.enabled,
		imageSource: image.source,
		contextLength,
		providerMaxOutput,
		contextSource: raw.context_length ? "api" : model.context_length ? "catalog" : "fallback",
		outputSource: outputLimit(raw) ? "api" : providerMaxOutput ? "catalog" : "fallback",
		budget: computeLanguageModelTokenBudget(contextLength, providerMaxOutput, 4096),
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
