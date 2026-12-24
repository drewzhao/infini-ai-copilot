import type { RequestSummary } from "./requestDiagnostics";
import type { TokenUsage } from "./usageMetrics";

/**
 * VS Code's BYOK handler recognizes a "usage" data part in Chat Completions
 * format. Keep the payload numeric and independent of the diagnostics archive.
 * Prompt and completion totals already include cached and reasoning tokens.
 */
export function copilotUsage(usage: TokenUsage | undefined, report: Pick<RequestSummary, "outcome" | "attempts">) {
	if (!usage || report.outcome !== "completed") return;
	// Gemini long decode sums billing across requests, which would count the
	// same prompt repeatedly. Let the host estimate these turns instead.
	if (report.attempts.some(({ trigger }) => trigger === "continuation" || trigger === "resume")) return;
	const { inputTokens, outputTokens, cachedTokens, reasoningTokens } = usage;
	if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0 || !Number.isSafeInteger(outputTokens) || outputTokens < 0)
		return;
	// Some endpoints send only the input count. Don't pass a synthesized zero.
	if (outputTokens === 0 && report.attempts.at(-1)?.stream?.usage?.outputTokens === undefined) return;
	return {
		prompt_tokens: inputTokens,
		completion_tokens: outputTokens,
		...(cachedTokens !== undefined && { prompt_tokens_details: { cached_tokens: cachedTokens } }),
		...(reasoningTokens !== undefined && { completion_tokens_details: { reasoning_tokens: reasoningTokens } }),
	};
}
