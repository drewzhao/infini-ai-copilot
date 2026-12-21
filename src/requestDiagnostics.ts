import { formatGatewayTraceContext } from "./gatewayTrace";
import { randomUUID } from "crypto";
import type { ModelTransport } from "./types";
import type { ReplaySnapshot } from "./replayDiagnostics";
import { StreamDiagnostics, type StreamSnapshot } from "./streamDiagnostics";

type Code =
	| "HTTP"
	| "NETWORK"
	| "TIMEOUT"
	| "CANCELLED"
	| "HISTORY_BLOCKED"
	| "GEMINI_HISTORY_SIGNATURE_MISSING"
	| "GEMINI_SIGNATURE_MISSING"
	| "GEMINI_SIGNATURE_ON_OTHER_PART"
	| "GEMINI_SIGNATURE_INVALID"
	| "GEMINI_PREFIX_MISMATCH"
	| "GEMINI_SIGNATURE_LOST"
	| "INVALID_SSE"
	| "INVALID_RESPONSE"
	| "PROVIDER_ERROR"
	| "OUTPUT_LIMIT"
	| "STREAM_INCOMPLETE"
	| "DELIVERY_UNCERTAIN"
	| "LOCAL_ERROR";
type Trigger = "initial" | "transport_retry" | "empty_text_retry" | "signature_retry" | "continuation" | "resume";
type Outcome = "completed" | "failed" | "cancelled" | "incomplete";
type Decision =
	| "retry"
	| "retry_matching_prefix"
	| "disabled"
	| "no_budget"
	| "already_retried"
	| "output_delivered"
	| "long_decode"
	| "cancelled"
	| "wire_mismatch"
	| "no_tools";
interface Attempt {
	attempt: number;
	trigger: Trigger;
	startedAt: string;
	durationMs: number;
	headersMs?: number;
	httpStatus?: number;
	trace?: string;
	stream?: StreamSnapshot;
	parsedGemini?: { calls: number; firstCallSigned?: boolean; signatureElsewhere: boolean };
	errorCode?: Code;
	retryDecision?: Decision;
	outcome: Outcome;
}
type Totals = {
	requests: number;
	inputTokens: number;
	outputTokens: number;
	missingInput: number;
	missingOutput: number;
};
function totals(): Totals {
	return { requests: 0, inputTokens: 0, outputTokens: 0, missingInput: 0, missingOutput: 0 };
}
function add(sum: Totals, stream?: StreamSnapshot) {
	sum.requests++;
	const usage = stream?.usage;
	if (usage?.inputTokens === undefined) sum.missingInput++;
	else sum.inputTokens += usage.inputTokens;
	if (usage?.outputTokens === undefined) sum.missingOutput++;
	else sum.outputTokens += usage.outputTokens;
}
export interface RequestSummary {
	id: string;
	startedAt: string;
	durationMs: number;
	model: string;
	protocol?: ModelTransport;
	outcome: Outcome;
	errorCode?: Code;
	attempts: Attempt[];
	omittedAttempts: number;
	replay?: Pick<ReplaySnapshot, "coverage" | "identified" | "ordinary" | "tools" | "omittedEmptySignatures">;
	delivery: {
		textBytes: number;
		otherParts: number;
		toolsAttempted: number;
		toolsSubmitted: number;
		uncertain: boolean;
		historyToolResults: number;
		firstOutputMs?: number;
	};
	usage: { all: Totals; failed: Totals; retries: Totals };
}

// Never serialize an Error, the request, headers, or a response part. Only
// allow-listed classifications and counters cross the request lifetime.
function classify(error: unknown, stream?: StreamSnapshot): Code {
	const name = error instanceof Error ? error.name : "";
	switch (name) {
		case "GeminiHistorySignatureError":
			return "GEMINI_HISTORY_SIGNATURE_MISSING";
		case "GeminiSignatureError":
			return stream?.firstCallSignature === "present"
				? "GEMINI_SIGNATURE_LOST"
				: stream?.signatureElsewhere
					? "GEMINI_SIGNATURE_ON_OTHER_PART"
					: "GEMINI_SIGNATURE_MISSING";
		case "VertexPrefixMismatchError":
			return "GEMINI_PREFIX_MISMATCH";
		case "HttpError":
		case "RateLimitError":
			return "HTTP";
		case "RequestTimeoutError":
			return "TIMEOUT";
		case "NetworkError":
			return "NETWORK";
	}
	if (!stream) return "LOCAL_ERROR";
	if (stream.readFailed) return "NETWORK";
	if (stream.firstCallSignature === "invalid") return "GEMINI_SIGNATURE_INVALID";
	if (stream.malformed) return "INVALID_SSE";
	if (["error", "blocked", "response.failed"].includes(stream.terminal ?? "")) return "PROVIDER_ERROR";
	if (
		["MAX_TOKENS", "length", "max_tokens", "max_output_tokens", "model_context_window_exceeded"].includes(
			stream.finishReason ?? ""
		)
	)
		return "OUTPUT_LIMIT";
	if (!stream.terminal || stream.terminal === "response.incomplete" || stream.terminal === "response.cancelled")
		return "STREAM_INCOMPLETE";
	return "INVALID_RESPONSE";
}
export function diagnosticModel(id: string) {
	return /^[a-zA-Z0-9_.:+/-]{1,128}$/.test(id) && !/(?:sk-|:\/\/|ghp_|github_pat_|bearer)/i.test(id) ? id : "…";
}

export class RequestRun {
	private readonly started = Date.now();
	private current?: Attempt;
	private metrics?: StreamDiagnostics;
	private start = 0;
	private readonly summary: RequestSummary = {
		id: randomUUID(),
		startedAt: new Date(this.started).toISOString(),
		durationMs: 0,
		model: "…",
		outcome: "completed",
		delivery: {
			textBytes: 0,
			otherParts: 0,
			toolsAttempted: 0,
			toolsSubmitted: 0,
			uncertain: false,
			historyToolResults: 0,
		},
		attempts: [],
		omittedAttempts: 0,
		usage: { all: totals(), failed: totals(), retries: totals() },
	};
	get id() {
		return this.summary.id;
	}
	get attemptCount() {
		return this.summary.omittedAttempts + this.summary.attempts.length;
	}
	get delivery() {
		return this.summary.delivery;
	}
	get wire() {
		return this.metrics?.snapshot();
	}
	get signatureRetried() {
		return this.summary.attempts.some((a) => a.trigger === "signature_retry");
	}
	constructor(model: string) {
		this.summary.model = diagnosticModel(model);
	}
	route(model: string, protocol: ModelTransport) {
		this.summary.model = diagnosticModel(model);
		this.summary.protocol = protocol;
	}
	replay(snapshot: ReplaySnapshot) {
		const { coverage, identified, ordinary, tools, omittedEmptySignatures } = snapshot;
		this.summary.replay = { coverage, identified, ordinary, tools, omittedEmptySignatures };
		if (snapshot.delivery === "blocked") this.summary.errorCode = "HISTORY_BLOCKED";
		return snapshot;
	}
	begin(trigger: Trigger) {
		this.close();
		this.start = Date.now();
		this.current = {
			attempt: this.attemptCount + 1,
			trigger,
			startedAt: new Date(this.start).toISOString(),
			durationMs: 0,
			outcome: "completed",
		};
		this.summary.attempts.push(this.current);
		if (this.summary.attempts.length > 32) {
			this.summary.attempts.shift();
			this.summary.omittedAttempts++;
		}
	}
	headers(status: number, headers: Headers) {
		const attempt = this.current!;
		attempt.headersMs = Date.now() - this.start;
		attempt.httpStatus = status;
		attempt.trace = formatGatewayTraceContext(headers) || undefined;
		if (status >= 200 && status < 300 && this.summary.protocol) {
			this.metrics = new StreamDiagnostics(this.summary.protocol);
			return this.metrics;
		}
	}
	parsedGemini(parts: readonly { part: { thoughtSignature?: string } }[]) {
		const calls = parts.filter((o) => "functionCall" in o.part);
		if (this.current)
			this.current.parsedGemini = {
				calls: calls.length,
				firstCallSigned: calls.length ? !!calls[0].part.thoughtSignature : undefined,
				signatureElsewhere: parts.some((o) => o !== calls[0] && !!o.part.thoughtSignature),
			};
	}
	decision(reason: Decision) {
		if (this.current) this.current.retryDecision = reason;
	}
	output() {
		this.delivery.firstOutputMs ??= Date.now() - this.started;
	}
	incomplete() {
		this.summary.outcome = "incomplete";
	}
	failedAttempt(error: unknown, cancelled = false) {
		if (!this.current) return;
		this.current.outcome = cancelled ? "cancelled" : "failed";
		this.current.errorCode = cancelled
			? "CANCELLED"
			: this.delivery.uncertain
				? "DELIVERY_UNCERTAIN"
				: classify(error, this.wire);
		this.close();
	}
	private close() {
		const a = this.current;
		if (!a) return;
		a.durationMs = Date.now() - this.start;
		a.stream = this.wire;
		if (
			a.outcome === "completed" &&
			this.summary.protocol === "anthropic" &&
			["max_tokens", "model_context_window_exceeded"].includes(a.stream?.finishReason ?? "")
		)
			this.incomplete();
		if (a.outcome === "completed" && this.summary.outcome === "incomplete") {
			a.outcome = "incomplete";
			a.errorCode = classify(undefined, a.stream);
		}
		const sums = this.summary.usage;
		add(sums.all, a.stream);
		if (a.outcome === "failed" || a.outcome === "incomplete") add(sums.failed, a.stream);
		if (a.trigger !== "initial" && a.trigger !== "continuation") add(sums.retries, a.stream);
		this.metrics = undefined;
		this.current = undefined;
	}
	finish(error?: unknown, cancelled = false) {
		if (error !== undefined || cancelled) {
			this.summary.outcome = cancelled ? "cancelled" : "failed";
			this.summary.errorCode = cancelled
				? "CANCELLED"
				: this.delivery.uncertain
					? "DELIVERY_UNCERTAIN"
					: (this.summary.errorCode ?? classify(error, this.wire));
			this.failedAttempt(error, cancelled);
		}
		this.close();
		if (this.summary.outcome === "incomplete") this.summary.errorCode = this.summary.attempts.at(-1)?.errorCode;
		this.summary.durationMs = Date.now() - this.started;
		return this.summary;
	}
}

export class RequestHistory {
	private recent: RequestSummary[] = [];
	private failures: RequestSummary[] = [];
	add(record: RequestSummary) {
		this.recent.unshift(record);
		this.recent.length = Math.min(50, this.recent.length);
		if (record.outcome === "failed" || record.outcome === "incomplete") {
			this.failures.unshift(record);
			this.failures.length = Math.min(10, this.failures.length);
		}
	}
	snapshot() {
		return { recent: [...this.recent], failures: [...this.failures] };
	}
}
