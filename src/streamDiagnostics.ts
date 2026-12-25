import type { ModelTransport } from "./types";
import { ChatUsageCounters, type TokenUsage } from "./usageMetrics";

interface Location {
	event: number;
	part: number;
}
type Signature = "present" | "absent" | "invalid";
interface Part extends Location {
	type: "thought" | "text" | "emptyText" | "functionCall" | "signature" | "unknown";
	signature: Signature;
}

/** One physical response. All positions are zero-based. Counts describe the
 * wire representation, not what the parser accepted or sent to VS Code. */
export interface StreamSnapshot {
	events: number;
	/** Probe only. Elapsed time from this HTTP request to a complete SSE data event. */
	firstEventMs?: number;
	lastEventMs?: number;
	readFailed?: boolean;
	bytes: number;
	malformed: number;
	calls: number;
	hasToolCallId: boolean;
	textBytes: number;
	thoughtBytes: number;
	finishReason?: string;
	terminal?: string;
	done: boolean;
	usage?: Partial<TokenUsage>;
	/** A cumulative count from before the limit (e.g. message_start) can be stale. */
	limitOutputMeasured?: true;
	reasoningContent: boolean;
	reasoningDetails: boolean;
	encryptedContent: boolean;
	summary: boolean;
	thinking: boolean;
	signature: boolean;
	firstCallSignature?: Signature;
	firstCall?: Location;
	signatureElsewhere: boolean;
	firstOtherSignature?: Location;
	firstOtherSignatureType?: Part["type"];
	parts: Part[];
	truncated: boolean;
}

const MAX_PARTS = 32;
const MAX_CALL_INDEXES = 128;
const reasons = new Set([
	"STOP",
	"CONTINUATION",
	"MAX_TOKENS",
	"SAFETY",
	"RECITATION",
	"LANGUAGE",
	"OTHER",
	"BLOCKLIST",
	"PROHIBITED_CONTENT",
	"SPII",
	"MALFORMED_FUNCTION_CALL",
	"UNEXPECTED_TOOL_CALL",
	"TOO_MANY_TOOL_CALLS",
	"stop",
	"length",
	"tool_calls",
	"function_call",
	"content_filter",
	"end_turn",
	"max_tokens",
	"stop_sequence",
	"tool_use",
	"pause_turn",
	"refusal",
	"model_context_window_exceeded",
	"completed",
	"incomplete",
	"cancelled",
	"failed",
	"max_output_tokens",
]);
const responseTerminals = new Set([
	"response.completed",
	"response.failed",
	"response.incomplete",
	"response.cancelled",
]);

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}
function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}
function bytes(value: unknown): number {
	return typeof value === "string" ? Buffer.byteLength(value) : 0;
}
function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}
function count(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Observe SSE data before the transport discards or normalizes any part.
 * Only keep allowlisted labels, counters and field presence. Never keep
 * untrusted payloads (even on parse failure), tool IDs, names, or signatures. */
export class StreamDiagnostics {
	private readonly stats: StreamSnapshot = {
		events: 0,
		bytes: 0,
		malformed: 0,
		calls: 0,
		hasToolCallId: false,
		textBytes: 0,
		thoughtBytes: 0,
		done: false,
		reasoningContent: false,
		reasoningDetails: false,
		encryptedContent: false,
		summary: false,
		thinking: false,
		signature: false,
		signatureElsewhere: false,
		parts: [],
		truncated: false,
	};
	private readonly indexes = new Set<number>();
	private readonly counters: Record<string, number> = {};
	private chatCounters?: ChatUsageCounters;

	constructor(
		private readonly transport: ModelTransport,
		private readonly probeStartedAt?: number
	) {}

	readFailed() {
		this.stats.readFailed = true;
	}
	observe(data: string, event?: string): void {
		const s = this.stats;
		s.events++;
		if (this.probeStartedAt !== undefined) {
			s.lastEventMs = Math.max(0, Date.now() - this.probeStartedAt);
			s.firstEventMs ??= s.lastEventMs;
		}
		try {
			s.bytes += bytes(data);
			const trimmed = data.trim();
			if (!trimmed || (event === "ping" && this.transport === "responses")) return;
			if (trimmed === "[DONE]") {
				s.done = true;
				if (this.transport === "openai") s.terminal = "[DONE]";
				return;
			}
			const obj: unknown = JSON.parse(data);
			if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
				s.malformed++;
				return;
			}
			const payload = fields(obj);
			const type = payload.type ?? event;
			if (payload.error != null || type === "error") s.terminal = "error";
			switch (this.transport) {
				case "vertex":
					return this.gemini(payload);
				case "anthropic":
					return this.messages(payload, type);
				case "responses":
					return this.responses(payload, type);
				case "openai":
					return this.chat(payload);
			}
		} catch {
			// Diagnostic observations can never abort a model request.
			s.malformed++;
		}
	}

	snapshot(): StreamSnapshot {
		// New plain objects only. A long decode may continue after this snapshot.
		return structuredClone(this.stats);
	}

	private finish(reason: unknown) {
		if (reason != null) this.stats.finishReason = typeof reason === "string" && reasons.has(reason) ? reason : "other";
	}

	private gemini(payload: Fields) {
		const s = this.stats;
		this.usage(payload.usageMetadata);
		if (fields(payload.promptFeedback).blockReason) s.terminal = "blocked";
		const candidate = fields(list(payload.candidates)[0]);
		this.finish(candidate.finishReason);
		if (candidate.finishReason) s.terminal = s.finishReason;
		if (s.finishReason === "MAX_TOKENS" && count(fields(payload.usageMetadata).candidatesTokenCount))
			s.limitOutputMeasured = true;
		for (const [part, value] of list(fields(candidate.content).parts).entries()) {
			const p = fields(value);
			const event = s.events - 1;
			const signed = p.thoughtSignature;
			const signature: Signature = signed === undefined ? "absent" : nonEmpty(signed) ? "present" : "invalid";
			let type: Part["type"] = "unknown";
			if ("functionCall" in p) {
				type = "functionCall";
				s.hasToolCallId ||= nonEmpty(fields(p.functionCall).id);
				if (s.calls === 0) {
					s.firstCall = { event, part };
					s.firstCallSignature = signature;
					s.signatureElsewhere = !!s.firstOtherSignature;
				}
				s.calls++;
			} else if (typeof p.text === "string") {
				if (p.thought === true) {
					type = "thought";
					s.thinking = true;
					s.thoughtBytes += bytes(p.text);
				} else {
					type = p.text ? "text" : "emptyText";
					s.textBytes += bytes(p.text);
				}
			} else if (signed !== undefined) type = "signature";

			// Keep the first relevant positions even when the stream contains
			// thousands of text fragments before or after the first call.
			if (signature === "present") {
				s.signature = true;
				if (s.firstCall?.event !== event || s.firstCall.part !== part) {
					s.firstOtherSignature ??= { event, part };
					s.firstOtherSignatureType ??= type;
					s.signatureElsewhere = !!s.firstCall;
				}
			}
			if (s.parts.length < MAX_PARTS) s.parts.push({ event, part, type, signature });
			else s.truncated = true;
		}
	}

	// Tool argument fragments and completed items can repeat the same call.
	private call(index: unknown, id: unknown) {
		this.stats.hasToolCallId ||= nonEmpty(id);
		const i = count(index) ? index : 0;
		if (this.indexes.has(i)) return;
		if (this.indexes.size === MAX_CALL_INDEXES) {
			this.stats.truncated = true;
			return;
		}
		this.indexes.add(i);
		this.stats.calls++;
	}

	private chat(payload: Fields) {
		this.usage(payload.usage);
		const s = this.stats;
		const choice = fields(list(payload.choices)[0]);
		const delta = fields(choice.delta);
		this.finish(choice.finish_reason);
		if (choice.finish_reason) s.terminal = s.finishReason;
		// The final usage-only event often follows the last choice.
		if (s.finishReason === "length") {
			const usage = fields(payload.usage);
			if (count(usage.completion_tokens ?? usage.output_tokens)) s.limitOutputMeasured = true;
		}
		s.textBytes += bytes(delta.content);
		for (const [index, item] of list(delta.tool_calls).entries()) {
			const call = fields(item);
			this.call(call.index ?? index, call.id);
		}
		const details = list(delta.reasoning_details ?? choice.reasoning_details);
		const reasoning = delta.reasoning_content ?? choice.reasoning_content;
		const thinking = choice.thinking ?? delta.thinking;
		s.reasoningContent ||= !!bytes(reasoning);
		s.thinking ||= !!bytes(thinking);
		if (details.length) {
			s.reasoningDetails = true;
			for (const raw of details) {
				const detail = fields(raw);
				s.thoughtBytes += bytes(detail.text ?? detail.summary);
				s.encryptedContent ||= detail.type === "reasoning.encrypted";
				s.summary ||= detail.type === "reasoning.summary";
			}
		} else s.thoughtBytes += bytes(thinking ?? reasoning);
	}

	private messages(payload: Fields, type: unknown) {
		this.usage(fields(payload.message).usage ?? payload.usage);
		const s = this.stats;
		const delta = fields(payload.delta);
		if (type === "message_stop") s.terminal = "message_stop";
		if (type === "message_delta") {
			this.finish(delta.stop_reason);
			if (
				(s.finishReason === "max_tokens" || s.finishReason === "model_context_window_exceeded") &&
				count(fields(payload.usage).output_tokens)
			)
				s.limitOutputMeasured = true;
		}
		if (type !== "content_block_start" && type !== "content_block_delta") return;
		const block = type === "content_block_start" ? fields(payload.content_block) : delta;
		if (block.type === "tool_use") this.call(payload.index, block.id);
		s.textBytes += bytes(block.text);
		s.thoughtBytes += bytes(block.thinking);
		s.thinking ||= block.type === "thinking" || block.type === "thinking_delta" || block.type === "redacted_thinking";
		s.signature ||= !!bytes(block.signature);
	}

	private responses(payload: Fields, type: unknown) {
		const s = this.stats;
		const response = fields(payload.response);
		this.usage(response.usage);
		if (type === "response.output_text.delta" || type === "response.refusal.delta") s.textBytes += bytes(payload.delta);
		if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
			s.thoughtBytes += bytes(payload.delta);
			if (type === "response.reasoning_summary_text.delta") s.summary = true;
			else s.reasoningContent = true;
		}
		if (type === "response.output_item.added" || type === "response.output_item.done") {
			const item = fields(payload.item);
			if (item.type === "function_call") this.call(payload.output_index, item.call_id);
			if (item.type === "reasoning") this.reasoning(item);
		}
		if (typeof type !== "string" || !responseTerminals.has(type)) return;
		s.terminal = type;
		this.finish(fields(response.incomplete_details).reason ?? response.status);
		if (
			type === "response.incomplete" &&
			s.finishReason === "max_output_tokens" &&
			count(fields(response.usage).output_tokens)
		)
			s.limitOutputMeasured = true;
		let text = 0,
			thought = 0;
		for (const [index, raw] of list(response.output).entries()) {
			const item = fields(raw);
			if (item.type === "function_call") this.call(index, item.call_id);
			if (item.type === "reasoning") {
				this.reasoning(item);
				for (const part of list(item.summary)) thought += bytes(fields(part).text);
				for (const part of list(item.content)) thought += bytes(fields(part).text);
			} else if (item.type === "message") {
				for (const part of list(item.content)) text += bytes(fields(part).text ?? fields(part).refusal);
			}
		}
		// The complete response repeats previous deltas. Count each byte once.
		s.textBytes = Math.max(s.textBytes, text);
		s.thoughtBytes = Math.max(s.thoughtBytes, thought);
	}

	private reasoning(item: Fields) {
		this.stats.summary ||= list(item.summary).length > 0;
		this.stats.encryptedContent ||= !!bytes(item.encrypted_content);
		this.stats.reasoningContent ||= list(item.content).length > 0;
	}

	// Usage is cumulative within a single HTTP response. Some streams send
	// input and output separately. Missing counters must not look like zeroes.
	private usage(raw: unknown) {
		if (!raw) return;
		const u = fields(raw);
		if (this.transport === "openai") {
			this.chatCounters ??= new ChatUsageCounters();
			this.chatCounters.observe(u);
			const usage = this.chatCounters.snapshot();
			if (Object.keys(usage).length) this.stats.usage = usage;
			return;
		}
		const c = this.counters;
		const gemini = this.transport === "vertex";
		const messages = this.transport === "anthropic";
		const details = fields(u.prompt_tokens_details ?? u.input_tokens_details);
		// On Messages, cache reads and writes are separate from input_tokens.
		// An OpenAI-style prompt_tokens aggregate may already include both.
		const input = gemini ? u.promptTokenCount : messages ? u.input_tokens : (u.prompt_tokens ?? u.input_tokens);
		const output = gemini ? u.candidatesTokenCount : (u.completion_tokens ?? u.output_tokens);
		const read = gemini ? u.cachedContentTokenCount : messages ? u.cache_read_input_tokens : details.cached_tokens;
		const write = messages ? u.cache_creation_input_tokens : details.cache_write_tokens;
		// Only Gemini reports thoughts separately from candidate output. Messages
		// and Responses already include these tokens in output_tokens.
		const breakdown = fields(u.output_tokens_details);
		const reasoning = messages ? breakdown.thinking_tokens : breakdown.reasoning_tokens;
		if (!gemini && count(reasoning)) c.reasoning = reasoning;
		if (messages) {
			if (count(u.prompt_tokens)) c.aggregate = u.prompt_tokens;
			// These are a breakdown of cache_creation_input_tokens. Never add them to the total again.
			const creation = fields(u.cache_creation);
			if (count(creation.ephemeral_5m_input_tokens)) c.write5m = creation.ephemeral_5m_input_tokens;
			if (count(creation.ephemeral_1h_input_tokens)) c.write1h = creation.ephemeral_1h_input_tokens;
		}
		if (count(input)) c.input = input;
		if (count(output)) c.output = output;
		if (count(read)) c.read = read;
		if (count(write)) c.write = write;
		if (gemini && count(u.toolUsePromptTokenCount)) c.tools = u.toolUsePromptTokenCount;
		if (gemini && count(u.thoughtsTokenCount)) c.thoughts = u.thoughtsTokenCount;
		const inputTokens =
			c.input === undefined ? c.aggregate : c.input + (messages ? (c.read ?? 0) + (c.write ?? 0) : (c.tools ?? 0));
		const outputTokens =
			c.output === undefined && c.thoughts === undefined ? undefined : (c.output ?? 0) + (c.thoughts ?? 0);
		const reasoningTokens = gemini ? c.thoughts : c.reasoning;
		const usage = {
			...(count(inputTokens) && { inputTokens }),
			...(count(outputTokens) && { outputTokens }),
			...(count(reasoningTokens) && count(outputTokens) && reasoningTokens <= outputTokens && { reasoningTokens }),
			...(count(c.read) && (messages || c.read <= c.input) && { cachedTokens: c.read }),
			...(count(c.write) && (messages || c.write <= c.input) && { cacheWriteTokens: c.write }),
			...(count(c.write5m) && { cacheWrite5mTokens: c.write5m }),
			...(count(c.write1h) && { cacheWrite1hTokens: c.write1h }),
		};
		if (Object.keys(usage).length) this.stats.usage = usage;
	}
}
