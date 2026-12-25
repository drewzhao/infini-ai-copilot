/** VS Code adds the two advertised limits to obtain the context window. */
export const PRACTICAL_MAX_OUTPUT_TOKENS = 32768;
export const PRACTICAL_OUTPUT_RESERVE_CONTEXT_RATIO = 0.25;
export const FALLBACK_OUTPUT_TOKENS = 4096;

// https://platform.qianwenai.com/docs/developer-guides/getting-started/latest-model
// Qwen4-Max counts thinking and the final answer against the same output limit.
export const QWEN4_MAX_CONTEXT = 1_000_000;

function finitePositiveInteger(value: number | undefined): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
		return undefined;
	}
	return Math.floor(value);
}

export function computePracticalOutputReserve(
	contextLength: number | undefined,
	providerMaxOutputTokens: number | undefined,
	practicalLimit = PRACTICAL_MAX_OUTPUT_TOKENS
): number {
	const context = finitePositiveInteger(contextLength);
	if (!context || context <= 1) {
		return 0;
	}
	// Some providers report the entire context as the maximum completion.
	// Keep room for a prompt on smaller models too.
	return Math.min(
		finitePositiveInteger(providerMaxOutputTokens) ?? FALLBACK_OUTPUT_TOKENS,
		finitePositiveInteger(practicalLimit) ?? PRACTICAL_MAX_OUTPUT_TOKENS,
		Math.max(1, Math.floor(context * PRACTICAL_OUTPUT_RESERVE_CONTEXT_RATIO))
	);
}

export function computeAdvertisedMaxInputTokens(
	contextLength: number | undefined,
	providerMaxOutputTokens: number | undefined
): number | undefined {
	const context = finitePositiveInteger(contextLength);
	return context && context - computePracticalOutputReserve(context, providerMaxOutputTokens);
}

export function computeLanguageModelTokenBudget(
	contextLength: number,
	providerMaxOutputTokens: number | undefined,
	fallbackMaxOutputTokens = FALLBACK_OUTPUT_TOKENS
): { maxInputTokens: number; maxOutputTokens: number } {
	const context = finitePositiveInteger(contextLength) ?? 1;
	const maxOutputTokens = computePracticalOutputReserve(
		context,
		finitePositiveInteger(providerMaxOutputTokens) ?? finitePositiveInteger(fallbackMaxOutputTokens) ?? 1
	);
	return { maxInputTokens: context - maxOutputTokens, maxOutputTokens };
}

/** Only for the reviewed GenStudio cloud qwen4-max Chat Completions route. */
export function computeQwen4ChatBudget(context: number, output: number | undefined) {
	const contextLength = Math.min(finitePositiveInteger(context) ?? 1, QWEN4_MAX_CONTEXT);
	const maxOutput = Math.min(finitePositiveInteger(output) ?? FALLBACK_OUTPUT_TOKENS, contextLength - 1);
	const limits = {
		thinking: { input: Math.min(contextLength, 983616), output: Math.min(maxOutput, 262144) },
		nonThinking: { input: Math.min(contextLength, 991808), output: Math.min(maxOutput, 131072) },
	};
	// The picker can change thinking mode between turns while the host keeps
	// the same input budget. Neither mode can exceed its own input ceiling.
	const budget = computeLanguageModelTokenBudget(contextLength, limits.thinking.output);
	budget.maxInputTokens = Math.min(budget.maxInputTokens, limits.thinking.input);
	// The standard million-token window supports the full output even though
	// it exceeds 25%. Retain the smaller allowance on reduced deployments.
	const dynamicLimit =
		contextLength === QWEN4_MAX_CONTEXT
			? limits.thinking.output
			: Math.min(limits.thinking.output, Math.floor(contextLength * PRACTICAL_OUTPUT_RESERVE_CONTEXT_RATIO));
	return { contextLength, limits, budget, dynamicLimit };
}
