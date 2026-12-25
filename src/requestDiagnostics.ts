import type { LanguageModelChatRequestMessage } from "vscode";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { isCompactedHistory, isCompactionInstruction } from "./copilotCompaction";
import type { MessagesCacheRequest, PromptCacheObservation } from "./anthropic/cacheDiagnostics";
import type { PromptCacheTtl } from "./anthropic/anthropicTypes";
import { formatGatewayTraceContext } from "./gatewayTrace";
import { randomUUID } from "crypto";
import type { ModelTransport } from "./types";
import { signatureOmissionCounts, type ReplaySnapshot } from "./replayDiagnostics";
import { StreamDiagnostics, type StreamSnapshot } from "./streamDiagnostics";
import { shouldDisableThinking } from "./thinkingMode";

type Code =
	| "HTTP"
	| "NETWORK"
	| "TIMEOUT"
	| "TEST_TOOL_CALL_INVALID"
	| "TEST_TOOL_RESULT_INVALID"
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
	| "INPUT_LIMIT"
	| "OUTPUT_LIMIT"
	| "STREAM_INCOMPLETE"
	| "DELIVERY_UNCERTAIN"
	| "LOCAL_ERROR";
type Trigger =
	| "initial"
	| "transport_retry"
	| "empty_text_retry"
	| "signature_retry"
	| "continuation"
	| "resume"
	| "connection_test"
	| "tool_call"
	| "tool_result";
type RequestKind = "chat" | "connection_test" | "tool_test";
export type TitlePurpose = "title-initial" | "title-refinement";

/** Do not persist or copy a prompt, generated title or unknown purpose from the host. */
export function diagnosticTitlePurpose(value: unknown): TitlePurpose | undefined {
	return value === "title-initial" || value === "title-refinement" ? value : undefined;
}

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
const transportReasons = ["rate_limit", "quota", "network", "http"] as const;
const transportActions = ["retry", "exhausted", "delay_too_long", "disabled", "stop", "cancelled"] as const;
const delaySources = ["retry-after-ms", "retry-after", "backoff"] as const;
export interface TransportDecision {
	readonly reason: (typeof transportReasons)[number];
	readonly action: (typeof transportActions)[number];
	/** Planned or requested delay, not elapsed time. Cancellation can interrupt a wait. */
	readonly delayMs?: number;
	readonly source?: (typeof delaySources)[number];
}

// Keep transport policy separate from Gemini's protocol-specific recovery.
// In particular, never archive raw provider error text or a Retry-After header.
export function diagnosticTransport(value?: TransportDecision): TransportDecision | undefined {
	if (!value || !transportReasons.includes(value.reason) || !transportActions.includes(value.action)) return;
	const { reason, action, delayMs, source } = value;
	return {
		reason,
		action,
		...(delayMs !== undefined && Number.isFinite(delayMs) && delayMs >= 0 && { delayMs }),
		...(source && delaySources.includes(source) && { source }),
	};
}

interface TestTimeout {
	phase: "waiting_headers" | "response_body" | "waiting_first_event" | "streaming" | "after_terminal";
	limitMs?: number;
}

interface Attempt {
	attempt: number;
	trigger: Trigger;
	startedAt: string;
	durationMs: number;
	headersMs?: number;
	timeout?: TestTimeout;
	httpStatus?: number;
	trace?: string;
	stream?: StreamSnapshot;
	parsedGemini?: { calls: number; firstCallSigned?: boolean; signatureElsewhere: boolean };
	errorCode?: Code;
	retryDecision?: Decision;
	transportDecision?: TransportDecision;
	outcome: Outcome;
}

// Reconstruct the observed phase even for older saved failures. A timeout
// before headers cannot tell us whether the provider received the request.
export function diagnosticTimeout(attempt: Attempt, limitMs = attempt.timeout?.limitMs): TestTimeout | undefined {
	if (attempt.errorCode !== "TIMEOUT" || !["connection_test", "tool_call", "tool_result"].includes(attempt.trigger))
		return;
	const { stream } = attempt;
	let phase: TestTimeout["phase"];
	if (attempt.httpStatus === undefined) phase = "waiting_headers";
	else if (!stream) phase = "response_body";
	else if (!stream.events) phase = "waiting_first_event";
	else if (stream.terminal || stream.done) phase = "after_terminal";
	else phase = "streaming";
	return { phase, ...(limitMs !== undefined && Number.isSafeInteger(limitMs) && limitMs > 0 && { limitMs }) };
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
const thinkingModes = ["enabled", "disabled", "auto"] as const;
const thinkingSources = [
	"profile",
	"builtin",
	"genstudio",
	"infiniai",
	"picker",
	"title",
	"service",
	"restored",
	"default",
] as const;
const thinkingScopes = ["global", "workspace", "workspaceFolder"] as const;
export interface ThinkingDiagnostic {
	readonly effective: (typeof thinkingModes)[number];
	readonly source: (typeof thinkingSources)[number];
	readonly pattern?: string;
	readonly scope?: (typeof thinkingScopes)[number];
}
/** Limits advertised to VS Code and the hint supplied by the host. Neither
 * represents the Runtime's currentTokens or the actual output of the model.
 * A new summary request can itself include history from a prior compaction. */
interface ContextDiagnostic {
	readonly maxInputTokens?: number;
	readonly maxOutputTokens?: number;
	/** Model policy for this request, independent of the advertised reserve. */
	readonly inputLimit?: number;
	readonly endsWithToolResult?: true;
	readonly contextLength?: number;
	readonly nearInputLimit?: true;
	readonly hostMaxTokens?: number;
	readonly requestMaxTokens?: number;
	readonly titleMaxTokens?: number;
	readonly summaryRequest?: true;
	readonly compactedHistory?: true;
}

// Local 1.151 appends a separate instruction to the rendered request and
// inserts the summary after the leading context. These markers classify a
// request for budgeting and diagnostics only. Never use them to authorize replay.
export function isLocalSummaryInstruction(instruction: string): boolean {
	return (
		instruction.startsWith("The conversation has grown too large for the context window and must be compacted now.") &&
		instruction.endsWith("Your ONLY task right now is to produce a comprehensive summary of the conversation so far.")
	);
}

function localChatCompaction(messages: readonly OpenAIChatMessage[]): ContextDiagnostic {
	const last = messages.at(-1);
	const instruction = last?.role === "user" && typeof last.content === "string" ? last.content.trim() : "";
	const previous = messages.at(-2)?.role;
	const summary = (previous === "user" || previous === "tool") && isLocalSummaryInstruction(instruction);
	const compacted = messages.slice(0, 3).some((message) => {
		if (message.role !== "user" || typeof message.content !== "string") return false;
		const text = message.content.trim();
		return text.startsWith("<conversation-summary>") && text.endsWith("</conversation-summary>");
	});
	return { ...(summary && { summaryRequest: true }), ...(compacted && { compactedHistory: true }) };
}

/** Diagnostic threshold for a measured API input, independent of the host's compaction trigger. */
export function isNearInputLimit(inputTokens: number, inputLimit: number): boolean {
	return (
		Number.isSafeInteger(inputLimit) &&
		inputLimit > 0 &&
		Number.isSafeInteger(inputTokens) &&
		inputTokens >= inputLimit * 0.95
	);
}

export function diagnosticContext(value: ContextDiagnostic): ContextDiagnostic {
	const positive = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n > 0;
	return {
		...(positive(value.maxInputTokens) && { maxInputTokens: value.maxInputTokens }),
		...(positive(value.maxOutputTokens) && { maxOutputTokens: value.maxOutputTokens }),
		...(positive(value.inputLimit) && { inputLimit: value.inputLimit }),
		...(positive(value.inputLimit) && value.endsWithToolResult === true && { endsWithToolResult: true }),
		...(positive(value.contextLength) && { contextLength: value.contextLength }),
		...(positive(value.inputLimit) && value.nearInputLimit === true && { nearInputLimit: true }),
		...(positive(value.hostMaxTokens) && { hostMaxTokens: value.hostMaxTokens }),
		...(positive(value.requestMaxTokens) && { requestMaxTokens: value.requestMaxTokens }),
		...(positive(value.titleMaxTokens) && { titleMaxTokens: value.titleMaxTokens }),
		...(value.summaryRequest === true && { summaryRequest: true }),
		...(value.compactedHistory === true && { compactedHistory: true }),
	};
}

export interface RequestSummary {
	kind?: RequestKind;
	purpose?: TitlePurpose;
	extensionVersion?: string;
	vscodeVersion?: string;
	id: string;
	startedAt: string;
	durationMs: number;
	model: string;
	protocol?: ModelTransport;
	outcome: Outcome;
	errorCode?: Code;
	attempts: Attempt[];
	omittedAttempts: number;
	thinking?: ThinkingDiagnostic;
	context?: ContextDiagnostic;
	cacheRequest?: MessagesCacheRequest;
	/** Message-level cache_control hints observed on the wire, not accepted breakpoints. */
	chatCacheMarkers?: number;
	promptCache?: PromptCacheObservation;
	requestedCacheTtl?: PromptCacheTtl;
	replay?: Pick<
		ReplaySnapshot,
		| "coverage"
		| "identified"
		| "ordinary"
		| "tools"
		| "signedThinkingBlocks"
		| "signatureOnlyBlocks"
		| "omittedEmptySignatures"
		| "skippedRejectedSignatures"
	> &
		Partial<Pick<ReplaySnapshot, "empty">>;
	delivery: {
		textBytes: number;
		noVisibleModelText?: true;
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
function exhaustedOutput(stream?: StreamSnapshot) {
	return ["MAX_TOKENS", "length", "max_tokens", "max_output_tokens", "model_context_window_exceeded"].includes(
		stream?.finishReason ?? ""
	);
}
function classify(error: unknown, stream?: StreamSnapshot, inputLimit?: number): Code {
	const name = error instanceof Error ? error.name : "";
	switch (name) {
		case "GeminiHistorySignatureError":
			return "GEMINI_HISTORY_SIGNATURE_MISSING";
		case "GeminiSignatureError":
			return classifySignature(stream);
		case "VertexPrefixMismatchError":
			return "GEMINI_PREFIX_MISMATCH";
		case "HttpError":
			if (
				inputLimit &&
				error instanceof Error &&
				"status" in error &&
				error.status === 400 &&
				"body" in error &&
				typeof error.body === "string" &&
				/\bRange of input length should be\s*\[\s*1\s*,\s*[1-9]\d{0,8}\s*\]/i.test(error.body)
			)
				return "INPUT_LIMIT";
			return "HTTP";
		case "RateLimitError":
			return "HTTP";
		case "RequestTimeoutError":
			return "TIMEOUT";
		case "NetworkError":
			return "NETWORK";
	}
	if (stream?.readFailed) return "NETWORK";
	if (stream?.firstCallSignature === "invalid") return "GEMINI_SIGNATURE_INVALID";
	if (stream?.malformed) return "INVALID_SSE";
	if (["error", "blocked", "response.failed"].includes(stream?.terminal ?? "")) return "PROVIDER_ERROR";
	if (exhaustedOutput(stream)) return "OUTPUT_LIMIT";
	if (name === "ToolProbeError") {
		const failure = (error as { failure?: unknown }).failure;
		if (failure === "signature") return classifySignature(stream);
		return failure === "result" ? "TEST_TOOL_RESULT_INVALID" : "TEST_TOOL_CALL_INVALID";
	}
	if (!stream) return "LOCAL_ERROR";
	if (!stream.terminal || stream.terminal === "response.incomplete" || stream.terminal === "response.cancelled")
		return "STREAM_INCOMPLETE";
	return "INVALID_RESPONSE";
}
function classifySignature(stream?: StreamSnapshot): Code {
	if (stream?.firstCallSignature === "present") return "GEMINI_SIGNATURE_LOST";
	if (stream?.firstCallSignature === "invalid") return "GEMINI_SIGNATURE_INVALID";
	return stream?.signatureElsewhere ? "GEMINI_SIGNATURE_ON_OTHER_PART" : "GEMINI_SIGNATURE_MISSING";
}

export function diagnosticModel(id: string) {
	// A stale picker entry can still include a private deployment id before routing.
	id = id.replace(/^gs-[0-9a-f-]{36}\//i, "");
	return /^[a-zA-Z0-9_.:+/-]{1,128}$/.test(id) && !/(?:sk-|:\/\/|ghp_|github_pat_|bearer)/i.test(id) ? id : "…";
}

// A rule comes from settings. Retain only the winning glob, subject to the
// same restrictions as a model ID. Never include the remaining settings.
export function diagnosticThinking(value: ThinkingDiagnostic, model?: string): ThinkingDiagnostic | undefined {
	const { effective, source, scope, pattern } = value;
	if (!thinkingModes.includes(effective) || !thinkingSources.includes(source)) return;
	const setting = source === "genstudio" || source === "infiniai";
	const result: ThinkingDiagnostic = {
		effective,
		source,
		...(setting && scope && thinkingScopes.includes(scope) && { scope }),
	};
	if (!setting && source !== "builtin") return result;
	if (typeof pattern !== "string" || !pattern || pattern.length > 128) return result;
	const sample = pattern.replaceAll("*", "x");
	if (sample === "…" || sample.startsWith("/") || sample.includes("../") || diagnosticModel(sample) !== sample)
		return result;
	if (model !== undefined && (model === "…" || !shouldDisableThinking(model, [pattern]))) return result;
	return { ...result, pattern };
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
	get attemptStartedAt() {
		return this.start;
	}
	requestedCacheTtl(ttl: PromptCacheTtl) {
		this.summary.requestedCacheTtl = ttl;
	}
	chatCacheRequest(body: Record<string, unknown>) {
		// Record what the extension requested, never infer a TTL from writes or
		// assume the service honored the legacy message-level markers.
		const options = body.prompt_cache_options as { ttl?: unknown } | undefined;
		if (options?.ttl === "5m" || options?.ttl === "1h") this.summary.requestedCacheTtl = options.ttl;
		if (Array.isArray(body.messages)) {
			let markers = 0;
			for (const message of body.messages) if (message?.cache_control?.type === "ephemeral") markers++;
			this.summary.chatCacheMarkers = markers;
		}
	}
	cacheRequest(request: MessagesCacheRequest) {
		this.summary.cacheRequest = request;
	}
	promptCache(observation: PromptCacheObservation) {
		this.summary.promptCache = observation;
	}
	thinking(value: ThinkingDiagnostic) {
		this.summary.thinking = diagnosticThinking(value, this.summary.model);
	}
	get wire() {
		return this.metrics?.snapshot();
	}
	get outputLimited() {
		return (
			this.summary.protocol === "anthropic" &&
			["max_tokens", "model_context_window_exceeded"].includes(this.wire?.finishReason ?? "")
		);
	}
	get isSummaryRequest() {
		return this.summary.context?.summaryRequest === true;
	}
	chatInputLimit(inputLimit: number, contextLength: number, messages: readonly OpenAIChatMessage[] = []) {
		if (this.summary.model !== "qwen4-max" || this.summary.protocol !== "openai" || this.isTitle) return;
		this.summary.context = diagnosticContext({
			...this.summary.context,
			inputLimit,
			contextLength,
			...localChatCompaction(messages),
			...(messages.at(-1)?.role === "tool" && { endsWithToolResult: true }),
		});
	}
	chatOutputLimit(limit: unknown) {
		if (typeof limit === "number") {
			this.summary.context = diagnosticContext({ ...this.summary.context, requestMaxTokens: limit });
		}
	}
	get isTitle() {
		return this.summary.purpose !== undefined;
	}
	get canDeliverTitle() {
		const wire = this.wire;
		return (
			this.isTitle &&
			this.summary.outcome === "completed" &&
			!!wire?.terminal &&
			!wire.calls &&
			!wire.malformed &&
			!wire.readFailed &&
			(wire.finishReason
				? ["stop", "STOP", "end_turn", "stop_sequence", "completed"].includes(wire.finishReason)
				: ["[DONE]", "message_stop", "response.completed"].includes(wire.terminal))
		);
	}
	get signatureRetried() {
		return this.summary.attempts.some((a) => a.trigger === "signature_retry");
	}
	constructor(model: string, kind: RequestKind = "chat") {
		this.summary.kind = kind;
		this.summary.model = diagnosticModel(model);
	}
	route(model: string, protocol: ModelTransport) {
		this.summary.model = diagnosticModel(model);
		this.summary.protocol = protocol;
	}
	title(purpose: TitlePurpose) {
		if (this.summary.kind === "chat") this.summary.purpose = diagnosticTitlePurpose(purpose);
	}
	titleOutputLimit(limit: unknown) {
		if (this.isTitle && typeof limit === "number") {
			this.summary.context = diagnosticContext({ ...this.summary.context, titleMaxTokens: limit });
		}
	}
	context(
		messages: readonly Pick<LanguageModelChatRequestMessage, "role" | "content">[],
		maxInputTokens: number,
		maxOutputTokens: number,
		hostMaxTokens?: unknown
	) {
		// LanguageModelChatMessageRole.User (1). Do not inspect tool outputs,
		// retain any text, or treat user-provided markers as proof of replay.
		const first = messages.find((m) => m.role === 1);
		const last = messages.at(-1);
		const matches = (m: typeof first, test: (text: string) => boolean) =>
			m?.role === 1 &&
			Array.isArray(m.content) &&
			m.content.some(
				(part) =>
					!!part && typeof part === "object" && "value" in part && typeof part.value === "string" && test(part.value)
			);
		this.summary.context = diagnosticContext({
			maxInputTokens,
			maxOutputTokens,
			hostMaxTokens: typeof hostMaxTokens === "number" ? hostMaxTokens : undefined,
			...(matches(first, isCompactedHistory) && { compactedHistory: true }),
			...(matches(last, isCompactionInstruction) && { summaryRequest: true }),
		});
	}
	replay(snapshot: ReplaySnapshot) {
		const { coverage, identified, ordinary, tools, signedThinkingBlocks, signatureOnlyBlocks } = snapshot;
		this.summary.replay = {
			coverage,
			identified,
			ordinary,
			tools,
			...((snapshot.protocol === "Messages" || snapshot.empty > 0) && {
				empty: snapshot.empty,
			}),
			...(signedThinkingBlocks && { signedThinkingBlocks }),
			...(signatureOnlyBlocks && { signatureOnlyBlocks }),
			...signatureOmissionCounts(snapshot),
		};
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
		// A status-only test does not consume a stream or verify a finish event.
		if (attempt.trigger === "connection_test" && this.summary.protocol !== "vertex") return;
		if (status >= 200 && status < 300 && this.summary.protocol) {
			this.metrics = new StreamDiagnostics(
				this.summary.protocol,
				this.summary.kind === "chat" ? undefined : this.start
			);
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
	// The transport decides whether to retry after failedAttempt closes the attempt.
	transportDecision(info: TransportDecision) {
		const last = this.summary.attempts.at(-1);
		if (this.current || last?.outcome !== "failed") return;
		const previous = last.transportDecision;
		last.transportDecision = diagnosticTransport(
			info.action === "cancelled" && previous?.action === "retry" ? { ...previous, action: "cancelled" } : info
		);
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
				: classify(error, this.wire, this.summary.context?.inputLimit);
		this.close(error);
	}
	private close(error?: unknown) {
		const a = this.current;
		if (!a) return;
		a.durationMs = Date.now() - this.start;
		a.stream = this.wire;
		if (a.errorCode === "TIMEOUT") {
			const limit = error instanceof Error && "timeoutMs" in error ? error.timeoutMs : undefined;
			a.timeout = diagnosticTimeout(a, typeof limit === "number" ? limit : undefined);
		}
		if (a.outcome === "completed" && this.outputLimited) this.incomplete();
		if (a.outcome === "completed" && this.summary.outcome === "incomplete") {
			a.outcome = "incomplete";
			a.errorCode = classify(undefined, a.stream);
		}
		const sums = this.summary.usage;
		add(sums.all, a.stream);
		if (a.outcome === "failed" || a.outcome === "incomplete") add(sums.failed, a.stream);
		if (["transport_retry", "empty_text_retry", "signature_retry", "resume"].includes(a.trigger))
			add(sums.retries, a.stream);
		this.metrics = undefined;
		this.current = undefined;
	}
	finish(error?: unknown, cancelled = false) {
		const pending = this.summary.attempts.at(-1)?.transportDecision;
		if (cancelled && pending?.action === "retry") this.transportDecision({ ...pending, action: "cancelled" });
		if (error !== undefined || cancelled) {
			this.summary.outcome = cancelled ? "cancelled" : "failed";
			this.summary.errorCode = cancelled
				? "CANCELLED"
				: this.delivery.uncertain
					? "DELIVERY_UNCERTAIN"
					: (this.summary.errorCode ?? classify(error, this.wire, this.summary.context?.inputLimit));
			this.failedAttempt(error, cancelled);
		}
		this.close();
		// Retries repeat the history. Only the final request measures its current size.
		const input = this.summary.attempts.at(-1)?.stream?.usage?.inputTokens;
		const context = this.summary.context;
		if (context?.inputLimit && input !== undefined && isNearInputLimit(input, context.inputLimit)) {
			this.summary.context = { ...context, nearInputLimit: true };
		}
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
	clear() {
		this.recent = [];
		this.failures = [];
	}
	snapshot(saved: readonly RequestSummary[] = []) {
		// A restored copy is a different object. Merge by local request id, never by model or time.
		const merged = new Map(this.failures.map((r) => [r.id, r]));
		for (const r of saved) if (!merged.has(r.id)) merged.set(r.id, r);
		const failures = [...merged.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 10);
		return { recent: [...this.recent], failures };
	}
}
