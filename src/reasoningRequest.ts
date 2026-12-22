import type { GenStudioModelConfiguration } from "./modelConfiguration";
import type { ReasoningDialectProfile } from "./reasoningDialect";

export interface ReasoningRequestControlOptions extends Pick<GenStudioModelConfiguration, "thinkingMode"> {
	readonly preserveThinking?: boolean;
	readonly clearThinking?: boolean;
}

export interface ReasoningRequestControlResult {
	readonly currentTurnControlKind: ReasoningDialectProfile["currentTurnControl"]["kind"];
	readonly preservationControlKind: ReasoningDialectProfile["preservationControl"]["kind"];
	readonly ignoredControls: readonly string[];
	readonly writtenFields: readonly string[];
}

export function shouldApplyReplayPreservationControl(input: {
	readonly allowThinkingRoundTrip: boolean;
	readonly profile: ReasoningDialectProfile;
}): boolean {
	if (!input.allowThinkingRoundTrip) {
		return false;
	}
	return (
		input.profile.preservationControl.kind === "glm-clear-thinking" ||
		input.profile.preservationControl.kind === "kimi-keep-all" ||
		input.profile.preservationControl.kind === "qwen-preserve-thinking"
	);
}

export function buildReplayPreservationRequestControls(input: {
	readonly allowThinkingRoundTrip: boolean;
	readonly profile: ReasoningDialectProfile;
	readonly configuredThinkingMode?: GenStudioModelConfiguration["thinkingMode"];
	readonly resetThinkingHistory?: boolean;
}): ReasoningRequestControlOptions | undefined {
	// Signed Messages replay preserves existing blocks. The current turn's
	// thinking controls are set separately when preparing the Messages body.
	if (!input.allowThinkingRoundTrip || input.profile.replayRisk === "anthropic-signed-best-effort") {
		return undefined;
	}
	const thinkingMode =
		input.resetThinkingHistory && input.profile.canEnableThinking
			? "enabled"
			: input.configuredThinkingMode === "disabled" || !input.profile.canEnableThinking
				? undefined
				: "enabled";
	const preserveThinking =
		!input.resetThinkingHistory && shouldApplyReplayPreservationControl(input) ? true : undefined;
	const clearThinking = input.resetThinkingHistory ? true : undefined;
	if (thinkingMode === undefined && preserveThinking === undefined && clearThinking === undefined) {
		return undefined;
	}
	const controls: {
		thinkingMode?: GenStudioModelConfiguration["thinkingMode"];
		preserveThinking?: boolean;
		clearThinking?: boolean;
	} = {};
	if (thinkingMode !== undefined) {
		controls.thinkingMode = thinkingMode;
	}
	if (preserveThinking !== undefined) {
		controls.preserveThinking = preserveThinking;
	}
	if (clearThinking !== undefined) {
		controls.clearThinking = clearThinking;
	}
	return controls;
}

function getThinkingObject(body: Record<string, unknown>): Record<string, unknown> {
	const existing = body.thinking;
	return typeof existing === "object" && existing !== null && !Array.isArray(existing)
		? { ...(existing as Record<string, unknown>) }
		: {};
}

function getAnthropicThinkingBudget(body: Record<string, unknown>): number {
	const maxTokens =
		typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens) ? Math.floor(body.max_tokens) : undefined;
	if (maxTokens === undefined || maxTokens <= 1) {
		return 1024;
	}
	return Math.max(1, Math.min(1024, maxTokens - 1));
}

function applyCurrentTurnControl(
	body: Record<string, unknown>,
	profile: ReasoningDialectProfile,
	thinkingMode: "enabled" | "disabled" | undefined,
	ignoredControls: string[],
	writtenFields: string[]
): void {
	if (!thinkingMode) {
		return;
	}
	if (thinkingMode === "disabled" && !profile.canDisableThinking) {
		ignoredControls.push("thinkingMode");
		return;
	}
	if (thinkingMode === "enabled" && !profile.canEnableThinking) {
		ignoredControls.push("thinkingMode");
		return;
	}
	if (thinkingMode === "disabled") {
		delete body.reasoning_effort;
		delete body.reasoning;
		delete body.output_config;
	}

	switch (profile.currentTurnControl.kind) {
		case "qwen-enable-thinking":
			body.enable_thinking = thinkingMode === "enabled";
			delete body.thinking;
			writtenFields.push("enable_thinking");
			return;
		case "thinking-type":
			body.thinking = {
				...getThinkingObject(body),
				type: thinkingMode,
			};
			delete body.enable_thinking;
			writtenFields.push("thinking.type");
			return;
		case "anthropic-thinking": {
			const control = profile.currentTurnControl;
			if (thinkingMode === "enabled" && control.enableMode === "adaptive") {
				body.thinking = {
					...getThinkingObject(body),
					type: "adaptive",
					display: control.adaptiveDisplay ?? "summarized",
				};
			} else {
				body.thinking =
					thinkingMode === "enabled"
						? {
								...getThinkingObject(body),
								type: "enabled",
								budget_tokens: getAnthropicThinkingBudget(body),
							}
						: {
								type: "disabled",
							};
			}
			delete body.enable_thinking;
			writtenFields.push("thinking.type");
			return;
		}
		case "none":
			ignoredControls.push("thinkingMode");
			return;
	}
}

function applyPreservationControl(
	body: Record<string, unknown>,
	profile: ReasoningDialectProfile,
	options: ReasoningRequestControlOptions,
	ignoredControls: string[],
	writtenFields: string[]
): void {
	if (options.preserveThinking === undefined && options.clearThinking === undefined) {
		return;
	}

	switch (profile.preservationControl.kind) {
		case "glm-clear-thinking": {
			const clearThinking = options.clearThinking ?? !options.preserveThinking;
			body.thinking = {
				...getThinkingObject(body),
				clear_thinking: clearThinking,
			};
			delete body.enable_thinking;
			writtenFields.push("thinking.clear_thinking");
			return;
		}
		case "kimi-keep-all": {
			const preserveThinking = options.preserveThinking ?? !options.clearThinking;
			body.thinking = {
				...getThinkingObject(body),
				keep: preserveThinking ? "all" : null,
			};
			delete body.enable_thinking;
			writtenFields.push("thinking.keep");
			return;
		}
		case "qwen-preserve-thinking":
			body.preserve_thinking = options.preserveThinking ?? !options.clearThinking;
			delete body.thinking;
			writtenFields.push("preserve_thinking");
			return;
		case "always-preserved":
		case "none":
			if (options.preserveThinking !== undefined) {
				ignoredControls.push("preserveThinking");
			}
			if (options.clearThinking !== undefined) {
				ignoredControls.push("clearThinking");
			}
			return;
	}
}

function applyReplayModeSelection(
	body: Record<string, unknown>,
	profile: ReasoningDialectProfile,
	writtenFields: string[]
): void {
	if (profile.family === "minimax") {
		body.reasoning_split = true;
		writtenFields.push("reasoning_split");
	}
}

export function applyReasoningRequestControls(
	body: Record<string, unknown>,
	profile: ReasoningDialectProfile,
	options: ReasoningRequestControlOptions
): ReasoningRequestControlResult {
	const ignoredControls: string[] = [];
	const writtenFields: string[] = [];

	applyReplayModeSelection(body, profile, writtenFields);
	applyCurrentTurnControl(body, profile, options.thinkingMode, ignoredControls, writtenFields);
	applyPreservationControl(body, profile, options, ignoredControls, writtenFields);

	return {
		currentTurnControlKind: profile.currentTurnControl.kind,
		preservationControlKind: profile.preservationControl.kind,
		ignoredControls,
		writtenFields,
	};
}
