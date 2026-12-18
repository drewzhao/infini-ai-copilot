/** VS Code adds the two advertised limits to obtain the context window. */
export const PRACTICAL_MAX_OUTPUT_TOKENS = 32768;
export const PRACTICAL_OUTPUT_RESERVE_CONTEXT_RATIO = 0.25;
export const FALLBACK_OUTPUT_TOKENS = 4096;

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
