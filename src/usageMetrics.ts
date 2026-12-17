/** Input is total prompt size, including tokens read from or written to the service's cache. */
export interface TokenUsage {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cachedTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly ttftMs?: number;
}

export interface RoutedUsage extends TokenUsage {
	readonly transport: string;
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function chatUsage(usage: Record<string, unknown>): TokenUsage | undefined {
	const input = count(usage.prompt_tokens);
	if (input === undefined) return undefined;
	const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
	const read = count(details?.cached_tokens);
	const write = count(details?.cache_write_tokens);
	return {
		inputTokens: input,
		outputTokens: count(usage.completion_tokens) ?? 0,
		...(read !== undefined && read <= input ? { cachedTokens: read } : {}),
		...(write !== undefined && write <= input ? { cacheWriteTokens: write } : {}),
	};
}

/** Messages reports three disjoint input counts. Merge raw cumulative SSE usage before calling. */
export function messagesUsage(usage: {
	input_tokens?: number;
	output_tokens?: number;
	cache_read_input_tokens?: number;
	cache_creation_input_tokens?: number;
}): TokenUsage | undefined {
	const input = count(usage.input_tokens);
	if (input === undefined) return undefined;
	const read = count(usage.cache_read_input_tokens);
	const write = count(usage.cache_creation_input_tokens);
	return {
		inputTokens: input + (read ?? 0) + (write ?? 0),
		outputTokens: count(usage.output_tokens) ?? 0,
		...(read !== undefined ? { cachedTokens: read } : {}),
		...(write !== undefined ? { cacheWriteTokens: write } : {}),
	};
}

/** Missing counters are not cache misses. Exclude incomplete reports from both sides of the ratio. */
export function summarizeUsage(records: readonly RoutedUsage[]) {
	let input = 0;
	let output = 0;
	let covered = 0;
	let measuredInput = 0;
	let measuredRead = 0;
	let cached: number | undefined;
	let written: number | undefined;
	let elapsed = 0;
	let timed = 0;
	for (const record of records) {
		input += record.inputTokens;
		output += record.outputTokens;
		const read = count(record.cachedTokens);
		const write = count(record.cacheWriteTokens);
		if (write !== undefined) written = (written ?? 0) + write;
		if (read !== undefined) cached = (cached ?? 0) + read;
		if (record.ttftMs !== undefined && Number.isFinite(record.ttftMs) && record.ttftMs >= 0) {
			elapsed += record.ttftMs;
			timed++;
		}
		if (read === undefined || read > record.inputTokens || (record.transport === "anthropic" && write === undefined)) {
			continue;
		}
		covered++;
		measuredInput += record.inputTokens;
		measuredRead += read;
	}
	return {
		requests: records.length,
		input,
		output,
		covered,
		cached,
		written,
		uncached: covered ? measuredInput - measuredRead : undefined,
		readShare: measuredInput ? measuredRead / measuredInput : undefined,
		meanTtftMs: timed ? Math.round(elapsed / timed) : undefined,
	};
}
