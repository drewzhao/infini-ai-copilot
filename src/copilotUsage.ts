import type { RequestSummary } from "./requestDiagnostics";
import type { TokenUsage } from "./usageMetrics";

// A token limit can end a valid, visible response. Report its measured size
// without marking the turn complete or making its reasoning replayable.
function measuredTruncation(usage: TokenUsage, report: RequestSummary): boolean {
	const stream = report.attempts.at(-1)?.stream;
	return (
		report.outcome === "incomplete" &&
		report.errorCode === "OUTPUT_LIMIT" &&
		report.kind === "chat" &&
		!report.purpose &&
		!report.context?.summaryRequest &&
		report.delivery.textBytes > 0 &&
		!report.delivery.noVisibleModelText &&
		!report.delivery.uncertain &&
		!report.delivery.toolsAttempted &&
		stream?.limitOutputMeasured === true &&
		(report.protocol !== "anthropic" || stream.terminal === "message_stop") &&
		stream.textBytes > 0 &&
		!stream.calls &&
		stream.usage?.inputTokens === usage.inputTokens &&
		stream.usage.outputTokens === usage.outputTokens &&
		usage.outputTokens > 0
	);
}

// The status bar can use an authoritative input even if output is missing.
export function measuredInput(usage: TokenUsage | undefined, report: RequestSummary) {
	if (!usage || (report.outcome !== "completed" && !measuredTruncation(usage, report))) return;
	// Gemini long decode sums billing across requests, which would count the
	// same prompt repeatedly. Let the host estimate these turns instead.
	if (report.attempts.some(({ trigger }) => trigger === "continuation" || trigger === "resume")) return;
	return Number.isSafeInteger(usage.inputTokens) && usage.inputTokens > 0 ? usage.inputTokens : undefined;
}

/**
 * Local validates all three totals. The Copilot BYOK bridge reads the input
 * and output counts separately. Emit one compatible "usage" part for both.
 * Prompt and completion totals already include cached and reasoning tokens.
 */
export function copilotUsage(usage: TokenUsage | undefined, report: RequestSummary) {
	if (!usage || measuredInput(usage, report) === undefined) return;
	const { inputTokens, outputTokens, cachedTokens, reasoningTokens } = usage;
	if (!Number.isSafeInteger(outputTokens) || outputTokens < 0) return;
	// Some endpoints send only the input count. Don't pass a synthesized zero.
	if (outputTokens === 0 && report.attempts.at(-1)?.stream?.usage?.outputTokens === undefined) return;
	const totalTokens = inputTokens + outputTokens;
	if (!Number.isSafeInteger(totalTokens)) return;
	return {
		prompt_tokens: inputTokens,
		completion_tokens: outputTokens,
		total_tokens: totalTokens,
		...(cachedTokens !== undefined && { prompt_tokens_details: { cached_tokens: cachedTokens } }),
		...(reasoningTokens !== undefined && { completion_tokens_details: { reasoning_tokens: reasoningTokens } }),
	};
}
