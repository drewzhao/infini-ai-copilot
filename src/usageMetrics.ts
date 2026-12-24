import type { AnthropicUsage } from "./anthropic/anthropicTypes";

/** Input is total prompt size, including tokens read from or written to the service's cache. */
export interface TokenUsage {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cachedTokens?: number;
	readonly cacheWriteTokens?: number;
	/** The service can optionally split total writes by retention period. */
	readonly cacheWrite5mTokens?: number;
	readonly cacheWrite1hTokens?: number;
	/** Reported breakdown, already included in the normalized outputTokens. */
	readonly reasoningTokens?: number;
	readonly ttftMs?: number;
}

export interface RoutedUsage extends TokenUsage {
	readonly transport: string;
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Only retain numeric counters across chunks. Chat usage is cumulative and
 * the last event may contain just the completion or the cache breakdown. */
export class ChatUsageCounters {
	private input?: number;
	private output?: number;
	private read?: number;
	private write?: number;
	private write5m?: number;
	private write1h?: number;
	private reasoning?: number;

	observe(usage: Record<string, unknown>) {
		const prompt = (usage.prompt_tokens_details ?? usage.input_tokens_details) as Record<string, unknown> | undefined;
		const completion = usage.completion_tokens_details as Record<string, unknown> | undefined;
		const creation = prompt?.cache_creation as Record<string, unknown> | undefined;
		this.input = count(usage.prompt_tokens ?? usage.input_tokens) ?? this.input;
		this.output = count(usage.completion_tokens ?? usage.output_tokens) ?? this.output;
		this.read = count(prompt?.cached_tokens) ?? this.read;
		// Qwen can report the same write total twice. Neither alias nor the
		// TTL breakdown is additional input on Chat Completions.
		this.write = count(prompt?.cache_write_tokens) ?? count(prompt?.cache_creation_input_tokens) ?? this.write;
		this.write5m = count(creation?.ephemeral_5m_input_tokens) ?? this.write5m;
		this.write1h = count(creation?.ephemeral_1h_input_tokens) ?? this.write1h;
		this.reasoning = count(completion?.reasoning_tokens) ?? this.reasoning;
	}

	snapshot(): Partial<TokenUsage> {
		const { input, output, read, write, write5m, write1h, reasoning } = this;
		const total = input !== undefined && write !== undefined && write <= input ? write : undefined;
		const limit = total ?? input;
		return {
			...(input !== undefined && { inputTokens: input }),
			...(output !== undefined && { outputTokens: output }),
			...(read !== undefined && input !== undefined && read <= input && { cachedTokens: read }),
			...(total !== undefined && { cacheWriteTokens: total }),
			...(write5m !== undefined && limit !== undefined && write5m <= limit && { cacheWrite5mTokens: write5m }),
			...(write1h !== undefined && limit !== undefined && write1h <= limit && { cacheWrite1hTokens: write1h }),
			...(reasoning !== undefined && output !== undefined && reasoning <= output && { reasoningTokens: reasoning }),
		};
	}

	result(): TokenUsage | undefined {
		if (this.input === undefined) return undefined;
		return { ...this.snapshot(), inputTokens: this.input, outputTokens: this.output ?? 0 };
	}
}

export function chatUsage(usage: Record<string, unknown>): TokenUsage | undefined {
	const counters = new ChatUsageCounters();
	counters.observe(usage);
	return counters.result();
}

/** Messages reports three disjoint input counts. Merge raw cumulative SSE usage before calling. */
export function messagesUsage(usage: AnthropicUsage): TokenUsage | undefined {
	const input = count(usage.input_tokens);
	if (input === undefined) return undefined;
	const read = count(usage.cache_read_input_tokens);
	const write = count(usage.cache_creation_input_tokens);
	const output = count(usage.output_tokens);
	const reasoning = count(usage.output_tokens_details?.thinking_tokens);
	return {
		inputTokens: input + (read ?? 0) + (write ?? 0),
		outputTokens: output ?? 0,
		...(reasoning !== undefined && output !== undefined && reasoning <= output && { reasoningTokens: reasoning }),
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
