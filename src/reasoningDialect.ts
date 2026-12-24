import type { ModelTransport } from "./types";
import { vertexAutomaticEffort, vertexEffortLevels } from "./vertex/vertexOptions";

export type DefaultThinkingState = "on" | "off" | "auto" | "forced" | "unknown";

export type CurrentTurnThinkingControlSpec =
	| { readonly kind: "none" }
	| { readonly kind: "qwen-enable-thinking" }
	| { readonly kind: "thinking-type" }
	| {
			readonly kind: "anthropic-thinking";
			readonly enableMode?: "enabled" | "adaptive";
			readonly adaptiveDisplay?: "summarized" | "omitted";
	  };

export type ReplayCarrier =
	| "responses_output"
	| "vertex_parts"
	| "none"
	| "reasoning_content"
	| "reasoning_details"
	| "think_tag_content"
	| "anthropic_thinking_block"
	| "unknown";

export type ReplayPreservationControlSpec =
	| { readonly kind: "none" }
	| { readonly kind: "always-preserved" }
	| { readonly kind: "glm-clear-thinking" }
	| { readonly kind: "kimi-keep-all" }
	| { readonly kind: "qwen-preserve-thinking" };

export type ReplayRisk =
	| "anthropic-signed-best-effort"
	| "responses-output-best-effort"
	| "vertex-thought-signature"
	| "none"
	| "reasoning-content-required-after-tool-call"
	| "reasoning-content-best-effort-after-tool-call"
	| "reasoning-content-required-for-all-assistant-messages"
	| "unknown";
export type ReplayScope = "tool-call-assistant-messages" | "all-assistant-messages";
export type RequiredToolChoiceControl = "specified-function" | "required-string" | "unsupported";
export type ReasoningEffortControl =
	| "none"
	| "openai-reasoning-effort"
	| "anthropic-output-config-effort"
	| "vertex-thinking-level";
export type ReasoningEffortLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type DefaultRequestThinkingMode = "enabled" | "disabled";

export interface ReasoningDialectProfile {
	readonly id: string;
	readonly transport: ModelTransport;
	readonly family: string;
	readonly defaultThinking: DefaultThinkingState;
	readonly currentTurnControl: CurrentTurnThinkingControlSpec;
	readonly replayCarrier: ReplayCarrier;
	readonly preservationControl: ReplayPreservationControlSpec;
	readonly canDisableThinking: boolean;
	readonly canEnableThinking: boolean;
	readonly replayRisk: ReplayRisk;
	readonly replayScope: ReplayScope;
	readonly replayRequiredByDefault?: boolean;
	readonly allowsMissingReplayPayload: boolean;
	readonly resetThinkingHistoryOnReplayGap: boolean;
	readonly requiredToolChoiceControl: RequiredToolChoiceControl;
	readonly reasoningEffortControl: ReasoningEffortControl;
	readonly reasoningEffortLevels?: readonly ReasoningEffortLevel[];
	readonly defaultReasoningEffort?: ReasoningEffortLevel;
	readonly chatTitle?: { readonly reasoningEffort: ReasoningEffortLevel; readonly maxTokens: number };
	readonly defaultRequestThinkingMode?: DefaultRequestThinkingMode;
}

export interface ResolveReasoningDialectProfileInput {
	readonly modelId: string;
	readonly transport: ModelTransport;
}

function normalizedModelId(modelId: string): string {
	return modelId.trim().toLowerCase();
}

type DefaultedReasoningDialectProfileFields =
	| "reasoningEffortControl"
	| "replayScope"
	| "allowsMissingReplayPayload"
	| "resetThinkingHistoryOnReplayGap"
	| "requiredToolChoiceControl";
type ReasoningDialectProfileInput = Omit<ReasoningDialectProfile, DefaultedReasoningDialectProfileFields> &
	Partial<Pick<ReasoningDialectProfile, DefaultedReasoningDialectProfileFields>>;

function profile(input: ReasoningDialectProfileInput): ReasoningDialectProfile {
	return {
		reasoningEffortControl: "none",
		replayScope: "tool-call-assistant-messages",
		allowsMissingReplayPayload: false,
		resetThinkingHistoryOnReplayGap: false,
		requiredToolChoiceControl: "specified-function",
		...input,
	};
}

const MIMO_OPENAI_REASONING_MODEL_IDS = new Set([
	"mimo-v2-pro",
	"mimo-v2-omni",
	"mimo-v2.5",
	"mimo-v2.5-pro",
	"mimo-v2.6-pro",
]);

const CLAUDE_ANTHROPIC_ADAPTIVE_THINKING_MODEL_IDS = new Set([
	"claude-opus-4-6",
	"claude-opus-4-7",
	"claude-sonnet-4-6",
]);

const CLAUDE_ANTHROPIC_BUDGETED_THINKING_MODEL_IDS = new Set(["claude-sonnet-4-5-20250929"]);

function claudeAnthropicThinkingProfile(input: {
	readonly id: string;
	readonly currentTurnControl: CurrentTurnThinkingControlSpec;
}): ReasoningDialectProfile {
	return profile({
		id: input.id,
		transport: "anthropic",
		family: "claude",
		defaultThinking: "off",
		currentTurnControl: input.currentTurnControl,
		replayCarrier: "anthropic_thinking_block",
		preservationControl: { kind: "none" },
		canDisableThinking: true,
		canEnableThinking: true,
		replayRisk: "reasoning-content-required-after-tool-call",
	});
}

// Exact Messages variants only. Keep their existing dialect IDs so saved tool
// turns still match. Some return thinking without a signature (notably Kimi).
const fullMessagesReplay = new Set(["glm-5.3", "glm-5.4", "kimi-k3", "kimi-k3.1-pro", "minimax-m4", "minimax-m2.7"]);

function anthropicProfile(modelId: string): ReasoningDialectProfile {
	if (modelId.startsWith("deepseek-v3.2-thinking")) {
		return profile({
			id: "deepseek-v3.2-thinking-anthropic",
			transport: "anthropic",
			family: "deepseek",
			defaultThinking: "forced",
			currentTurnControl: { kind: "none" },
			replayCarrier: "anthropic_thinking_block",
			preservationControl: { kind: "none" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "reasoning-content-required-after-tool-call",
			reasoningEffortControl: "anthropic-output-config-effort",
		});
	}

	if (modelId.startsWith("deepseek-v3.2")) {
		return profile({
			id: "deepseek-v3.2-anthropic",
			transport: "anthropic",
			family: "deepseek",
			defaultThinking: "off",
			currentTurnControl: { kind: "anthropic-thinking" },
			replayCarrier: "anthropic_thinking_block",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-required-after-tool-call",
			reasoningEffortControl: "anthropic-output-config-effort",
		});
	}

	if (modelId.startsWith("deepseek-v4")) {
		return profile({
			id: "deepseek-v4-anthropic-safe-off",
			transport: "anthropic",
			family: "deepseek",
			defaultThinking: "off",
			defaultRequestThinkingMode: "disabled",
			currentTurnControl: { kind: "anthropic-thinking" },
			replayCarrier: "anthropic_thinking_block",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: false,
			replayRisk: "none",
		});
	}

	if (modelId.includes("kimi-k2")) {
		return profile({
			id: "kimi-k2-anthropic-safe-off",
			transport: "anthropic",
			family: "kimi",
			defaultThinking: "off",
			defaultRequestThinkingMode: "disabled",
			currentTurnControl: { kind: "anthropic-thinking" },
			replayCarrier: "anthropic_thinking_block",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: false,
			replayRisk: "none",
		});
	}

	if (CLAUDE_ANTHROPIC_ADAPTIVE_THINKING_MODEL_IDS.has(modelId)) {
		return claudeAnthropicThinkingProfile({
			id: "claude-anthropic-adaptive-thinking",
			currentTurnControl: { kind: "anthropic-thinking", enableMode: "adaptive" },
		});
	}

	if (CLAUDE_ANTHROPIC_BUDGETED_THINKING_MODEL_IDS.has(modelId)) {
		return claudeAnthropicThinkingProfile({
			id: "claude-anthropic-budgeted-thinking",
			currentTurnControl: { kind: "anthropic-thinking", enableMode: "enabled" },
		});
	}

	if (modelId.includes("claude")) {
		return profile({
			id: "claude-anthropic-unknown",
			transport: "anthropic",
			family: "claude",
			defaultThinking: "unknown",
			currentTurnControl: { kind: "none" },
			replayCarrier: "anthropic_thinking_block",
			preservationControl: { kind: "none" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "unknown",
		});
	}

	const isGlmDefaultThinking = /^glm-(5|4\.7)(\.|$|-)/.test(modelId) || modelId === "glm-5" || modelId === "glm-4.7";
	return profile({
		id: isGlmDefaultThinking ? "glm-5-default-thinking" : "anthropic-messages-compatible",
		replayScope: fullMessagesReplay.has(modelId) ? "all-assistant-messages" : "tool-call-assistant-messages",
		transport: "anthropic",
		family: modelId.split(/[-_.]/)[0] || "anthropic",
		defaultThinking: isGlmDefaultThinking ? "on" : "unknown",
		currentTurnControl: { kind: "none" },
		replayCarrier: "anthropic_thinking_block",
		preservationControl: { kind: "none" },
		canDisableThinking: false,
		canEnableThinking: false,
		replayRisk: "reasoning-content-required-after-tool-call",
	});
}

function openAIProfile(modelId: string): ReasoningDialectProfile {
	if (modelId === "deepseek-r1") {
		return profile({
			id: "deepseek-r1-forced-reasoning",
			transport: "openai",
			family: "deepseek",
			defaultThinking: "forced",
			currentTurnControl: { kind: "none" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "reasoning-content-required-after-tool-call",
		});
	}

	if (modelId.includes("minimax")) {
		return profile({
			id: modelId.includes("minimax-m2") ? "minimax-m2" : "minimax-reasoning-split",
			transport: "openai",
			family: "minimax",
			defaultThinking: "unknown",
			currentTurnControl: { kind: "none" },
			replayCarrier: "reasoning_details",
			preservationControl: { kind: "none" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "reasoning-content-required-after-tool-call",
		});
	}

	if (modelId === "kimi-k2-thinking") {
		return profile({
			id: "kimi-k2-thinking-legacy",
			transport: "openai",
			family: "kimi",
			defaultThinking: "forced",
			currentTurnControl: { kind: "none" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			requiredToolChoiceControl: "unsupported",
		});
	}

	if (modelId === "kimi-k2.5") {
		return profile({
			id: "kimi-k2.5-toggleable",
			transport: "openai",
			family: "kimi",
			defaultThinking: "on",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			requiredToolChoiceControl: "unsupported",
		});
	}

	if (modelId === "kimi-k2.6") {
		return profile({
			id: "kimi-k2.6-toggleable-preserved",
			transport: "openai",
			family: "kimi",
			defaultThinking: "on",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "kimi-keep-all" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-required-for-all-assistant-messages",
			replayScope: "all-assistant-messages",
			replayRequiredByDefault: false,
			allowsMissingReplayPayload: true,
			requiredToolChoiceControl: "unsupported",
		});
	}

	if (modelId === "kimi-k2.7-code" || modelId === "kimi-k2.7-code-highspeed") {
		return profile({
			id: "kimi-k2.7-code-forced-preserved",
			transport: "openai",
			family: "kimi",
			defaultThinking: "forced",
			currentTurnControl: { kind: "none" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "always-preserved" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "reasoning-content-required-for-all-assistant-messages",
			replayScope: "all-assistant-messages",
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
			requiredToolChoiceControl: "unsupported",
		});
	}

	if (modelId === "deepseek-v4.1-flash-1214") {
		return profile({
			id: `${modelId}-openai`,
			transport: "openai",
			family: "deepseek",
			defaultThinking: "on",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-required-for-all-assistant-messages",
			replayScope: "all-assistant-messages",
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
			requiredToolChoiceControl: "required-string",
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["low", "medium", "high", "max"],
		});
	}

	// K3 always reasons. Keep both dialect IDs stable for previously saved turns.
	if (modelId === "kimi-k3" || modelId === "kimi-k3.1-pro") {
		const pro = modelId === "kimi-k3.1-pro";
		return profile({
			id: pro ? "kimi-k3.1-pro-openai" : "kimi-k3-forced-preserved",
			transport: "openai",
			family: "kimi",
			defaultThinking: "forced",
			currentTurnControl: { kind: "none" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "always-preserved" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "reasoning-content-required-for-all-assistant-messages",
			replayScope: "all-assistant-messages",
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
			requiredToolChoiceControl: "required-string",
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["low", "high", "max"],
			// Automatic on Pro leaves the effort to the service in interactive chat.
			...(pro ? { chatTitle: { reasoningEffort: "low", maxTokens: 256 } } : { defaultReasoningEffort: "max" }),
		});
	}

	if (/^glm-5\.2(\.|$|-)/.test(modelId)) {
		return profile({
			id: "glm-5.2-openai",
			transport: "openai",
			family: "glm",
			defaultThinking: "on",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "glm-clear-thinking" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			allowsMissingReplayPayload: true,
			resetThinkingHistoryOnReplayGap: true,
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["high", "max"],
			defaultReasoningEffort: "max",
		});
	}

	if (modelId === "glm-5.3-flash") {
		return profile({
			id: "glm-5.3-flash-forced-thinking",
			transport: "openai",
			family: "glm",
			defaultThinking: "forced",
			currentTurnControl: { kind: "none" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "glm-clear-thinking" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			allowsMissingReplayPayload: true,
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["low", "high", "max"],
			defaultReasoningEffort: "max",
		});
	}

	if (/^glm-5\.3(\.|$|-)/.test(modelId)) {
		return profile({
			id: "glm-5.3-forced-thinking",
			transport: "openai",
			family: "glm",
			defaultThinking: "forced",
			currentTurnControl: { kind: "none" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "glm-clear-thinking" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			allowsMissingReplayPayload: true,
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["low", "high", "max"],
			defaultReasoningEffort: "max",
		});
	}

	if (/^glm-(5|4\.7)(\.|$|-)/.test(modelId) || modelId === "glm-5" || modelId === "glm-4.7") {
		return profile({
			id: "glm-5-default-thinking",
			transport: "openai",
			family: "glm",
			defaultThinking: "on",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "glm-clear-thinking" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
		});
	}

	if (/^glm-4\.6(\.|$|-)/.test(modelId) || modelId === "glm-4.6") {
		return profile({
			id: "glm-4-6-auto-thinking",
			transport: "openai",
			family: "glm",
			defaultThinking: "auto",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "glm-clear-thinking" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-required-after-tool-call",
		});
	}

	if (MIMO_OPENAI_REASONING_MODEL_IDS.has(modelId)) {
		return profile({
			id: "mimo-v2-openai",
			transport: "openai",
			family: "mimo",
			defaultThinking: "unknown",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-required-after-tool-call",
			reasoningEffortControl: "openai-reasoning-effort",
			defaultReasoningEffort: "high",
		});
	}

	if (modelId.startsWith("mimo-v2")) {
		return profile({
			id: "mimo-v2-openai-safe-off",
			transport: "openai",
			family: "mimo",
			defaultThinking: "off",
			defaultRequestThinkingMode: "disabled",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: false,
			replayRisk: "none",
		});
	}

	if (modelId === "deepseek-v4-pro" || modelId === "deepseek-v4-flash") {
		return profile({
			id: "deepseek-v4-openai",
			transport: "openai",
			family: "deepseek",
			defaultThinking: "unknown",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["high", "max"],
			requiredToolChoiceControl: "required-string",
		});
	}

	if (modelId === "deepseek-v4.1-flash") {
		return profile({
			id: "deepseek-v4.1-flash-openai",
			transport: "openai",
			family: "deepseek",
			defaultThinking: "on",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			allowsMissingReplayPayload: true,
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["low", "high", "max"],
			defaultReasoningEffort: "high",
			requiredToolChoiceControl: "required-string",
		});
	}

	if (modelId === "deepseek-v4-flash-0731") {
		return profile({
			id: "deepseek-v4-flash-0731-openai",
			transport: "openai",
			family: "deepseek",
			defaultThinking: "unknown",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["low", "high", "max"],
			defaultReasoningEffort: "high",
			requiredToolChoiceControl: "required-string",
		});
	}

	if (modelId === "deepseek-v4-pro-0813") {
		return profile({
			id: "deepseek-v4-pro-0813-openai",
			transport: "openai",
			family: "deepseek",
			defaultThinking: "unknown",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: true,
			replayRisk: "reasoning-content-best-effort-after-tool-call",
			reasoningEffortControl: "openai-reasoning-effort",
			reasoningEffortLevels: ["low", "high", "max"],
			defaultReasoningEffort: "high",
			requiredToolChoiceControl: "required-string",
		});
	}

	if (modelId.startsWith("deepseek-v4")) {
		return profile({
			id: "deepseek-v4-openai-safe-off",
			transport: "openai",
			family: "deepseek",
			defaultThinking: "off",
			defaultRequestThinkingMode: "disabled",
			currentTurnControl: { kind: "thinking-type" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "none" },
			canDisableThinking: true,
			canEnableThinking: false,
			replayRisk: "none",
			requiredToolChoiceControl: "required-string",
		});
	}

	if (modelId.includes("qwen") && modelId.includes("vl")) {
		return profile({
			id: modelId.includes("thinking") ? "qwen3-vl-forced-thinking" : "qwen3-vl-hybrid",
			transport: "openai",
			family: "qwen-vl",
			defaultThinking: modelId.includes("thinking") ? "forced" : "unknown",
			currentTurnControl: modelId.includes("thinking") ? { kind: "none" } : { kind: "qwen-enable-thinking" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "qwen-preserve-thinking" },
			canDisableThinking: !modelId.includes("thinking"),
			canEnableThinking: !modelId.includes("thinking"),
			replayRisk: "reasoning-content-required-after-tool-call",
		});
	}

	if (modelId.includes("qwen")) {
		const forcedThinking = modelId.includes("thinking") || modelId.includes("qwq");
		return profile({
			id: forcedThinking
				? "qwen3-forced-thinking"
				: modelId.includes("instruct")
					? "qwen3-instruct"
					: "qwen3-open-hybrid",
			transport: "openai",
			family: "qwen",
			defaultThinking: forcedThinking ? "forced" : modelId.includes("instruct") ? "off" : "unknown",
			currentTurnControl: forcedThinking ? { kind: "none" } : { kind: "qwen-enable-thinking" },
			replayCarrier: "reasoning_content",
			preservationControl: { kind: "qwen-preserve-thinking" },
			canDisableThinking: !forcedThinking,
			canEnableThinking: !forcedThinking,
			replayRisk: "reasoning-content-required-after-tool-call",
		});
	}

	return profile({
		id: "unknown",
		transport: "openai",
		family: "unknown",
		defaultThinking: "unknown",
		currentTurnControl: { kind: "none" },
		replayCarrier: "unknown",
		preservationControl: { kind: "none" },
		canDisableThinking: false,
		canEnableThinking: false,
		replayRisk: "unknown",
	});
}

export function resolveReasoningDialectProfile(input: ResolveReasoningDialectProfileInput): ReasoningDialectProfile {
	const modelId = normalizedModelId(input.modelId);
	if (input.transport === "responses") {
		return profile({
			id: "responses-stateless-v1",
			transport: "responses",
			family: "responses",
			defaultThinking: "auto",
			currentTurnControl: { kind: "none" },
			replayCarrier: "responses_output",
			replayScope: "all-assistant-messages",
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
			preservationControl: { kind: "none" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "responses-output-best-effort",
			// Expose an optional picker only. Never infer an effort value from a model ID.
			reasoningEffortControl: /^gpt-(?:[5-9]|[1-9]\d+)(?:[.-]|$)/.test(modelId) ? "openai-reasoning-effort" : "none",
			reasoningEffortLevels: ["low", "medium", "high"],
		});
	}
	if (input.transport === "anthropic") {
		return anthropicProfile(modelId);
	}
	if (input.transport === "vertex") {
		// Preserve returned signed parts on any explicitly selected native
		// endpoint. Only advertise effort levels on known model variants.
		const levels = vertexEffortLevels(input.modelId);
		return profile({
			id: "vertex-generate-content",
			transport: "vertex",
			family: "vertex",
			defaultThinking: "auto",
			currentTurnControl: { kind: "none" },
			replayCarrier: "vertex_parts",
			replayScope: "all-assistant-messages",
			replayRequiredByDefault: true,
			allowsMissingReplayPayload: true,
			preservationControl: { kind: "none" },
			canDisableThinking: false,
			canEnableThinking: false,
			replayRisk: "vertex-thought-signature",
			reasoningEffortControl: levels.length ? "vertex-thinking-level" : "none",
			reasoningEffortLevels: levels,
			defaultReasoningEffort: vertexAutomaticEffort(input.modelId),
		});
	}
	return openAIProfile(modelId);
}
