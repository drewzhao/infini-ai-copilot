import * as vscode from "vscode";
import type { ApiUsage } from "../commonApi";
import type { OpenAIChatMessage } from "../openai/openaiTypes";
import { resolveGenStudioModelConfiguration } from "../modelConfiguration";
import { resolveReasoningDialectProfile } from "../reasoningDialect";
import { readSseEvents } from "../sse";
import { chatUsage } from "../usageMetrics";
import { convertToolsToOpenAI, StreamParseError } from "../utils";
import {
	isRecord,
	isResponsesOutput,
	responsesAssistant,
	responsesInput,
	type ResponsesLookup,
	type ResponsesOutputItem,
} from "./codec";

export interface ResponsesRequestOptions {
	readonly model: string;
	readonly messages: readonly OpenAIChatMessage[];
	readonly options: vscode.ProvideLanguageModelChatResponseOptions;
	readonly lookup?: ResponsesLookup;
	readonly maxOutputTokens?: number;
	readonly reasoningSupported?: boolean;
	readonly promptCacheKey?: string;
}

export function buildResponsesRequest({
	model,
	messages,
	options,
	lookup,
	maxOutputTokens,
	reasoningSupported = true,
	promptCacheKey,
}: ResponsesRequestOptions): Record<string, unknown> {
	const configuration = resolveGenStudioModelConfiguration(options, { maxOutputTokens });
	const { tools, tool_choice } = convertToolsToOpenAI(options, "required-string", true);
	const body: Record<string, unknown> = {
		model,
		input: responsesInput(messages, reasoningSupported ? lookup : undefined),
		stream: true,
		store: false,
	};
	if (promptCacheKey) body.prompt_cache_key = promptCacheKey;
	if (reasoningSupported) {
		body.include = ["reasoning.encrypted_content"];
		const profile = resolveReasoningDialectProfile({ modelId: model, transport: "responses" });
		if (profile.reasoningEffortControl !== "none") {
			// Ignore stale settings from a different protocol's model picker.
			const selected = configuration.reasoningEffort;
			if (selected && profile.reasoningEffortLevels?.includes(selected)) {
				body.reasoning = { effort: selected };
			}
		}
	}
	if (configuration.maxOutputTokens !== undefined) body.max_output_tokens = configuration.maxOutputTokens;
	if (tools?.length) {
		body.tools = tools.map((tool) => ({ type: "function", ...tool.function, strict: false }));
		body.tool_choice = tool_choice;
	}
	return body;
}

export interface ResponsesResult {
	readonly output: ResponsesOutputItem[];
	readonly assistant: OpenAIChatMessage;
	readonly usage?: ApiUsage;
	readonly model?: string;
}

function responsesUsage(usage: unknown, ttftMs?: number): ApiUsage | undefined {
	if (!isRecord(usage)) return undefined;
	const counts = chatUsage({
		prompt_tokens: usage.input_tokens,
		prompt_tokens_details: usage.input_tokens_details,
		completion_tokens: usage.output_tokens,
		completion_tokens_details: usage.output_tokens_details,
	});
	return counts && ttftMs !== undefined ? { ...counts, ttftMs } : counts;
}

// Keep partial output out of the successful result type and the replay store.
export class ResponsesOutputLimitError extends StreamParseError {
	constructor(readonly usage: ApiUsage) {
		super("Responses reached the output limit.");
	}
}

function parseData(data: string): Record<string, unknown> {
	try {
		const event: unknown = JSON.parse(data);
		if (isRecord(event)) return event;
	} catch {
		// JSON parse errors may quote private response data.
	}
	throw new StreamParseError("Malformed Responses stream event.");
}

function finished(response: unknown, request: Record<string, unknown>): ResponsesResult {
	if (
		!isRecord(response) ||
		response.error != null ||
		(response.status !== undefined && response.status !== "completed")
	) {
		throw new StreamParseError("Responses completion is missing or has an unexpected status.");
	}
	const output = response.output;
	if (!isResponsesOutput(output)) throw new StreamParseError("Invalid or unsupported Responses output.");
	const assistant = responsesAssistant(output);
	const calls = assistant.tool_calls ?? [];
	if (!calls.length && !String(assistant.content ?? "").trim()) {
		throw new StreamParseError("Responses completed without a visible reply or tool call.");
	}
	const names = new Set(Array.isArray(request.tools) ? request.tools.filter(isRecord).map((t) => t.name) : []);
	if (calls.some((call) => !names.has(call.function.name))) {
		throw new StreamParseError("Responses requested a tool that was not offered.");
	}
	return { output, assistant, model: typeof response.model === "string" ? response.model : undefined };
}

/**
 * Only a successful response.completed carries authoritative ordered output.
 * Do not expose partial tool arguments, or dispatch tools before validation.
 */
export async function processResponsesStream(
	body: ReadableStream<Uint8Array>,
	progress: vscode.Progress<vscode.LanguageModelResponsePart>,
	token: vscode.CancellationToken,
	requestBody: Record<string, unknown>,
	startedAt?: number
): Promise<ResponsesResult> {
	let streamed = "";
	let ttftMs: number | undefined;
	const markFirst = () => {
		if (ttftMs === undefined && startedAt !== undefined)
			ttftMs = Math.max(0, Math.round(performance.now() - startedAt));
	};
	const checkCancellation = () => {
		if (token.isCancellationRequested) throw new vscode.CancellationError();
	};
	try {
		for await (const { event, data } of readSseEvents(body, token)) {
			checkCancellation();
			if (!data.trim() || event === "ping") continue;
			if (data.trim() === "[DONE]") break;
			const payload = parseData(data);
			const type = payload.type ?? event;
			if (event && event !== "message" && event !== type) {
				throw new StreamParseError("Conflicting Responses event type.");
			}
			if (payload.error != null || type === "error" || type === "response.failed") {
				throw new StreamParseError("Responses returned a failure event.");
			}
			if (type === "response.incomplete" && streamed.trim() && isRecord(payload.response)) {
				const response = payload.response;
				if (
					response.error == null &&
					(response.status === undefined || response.status === "incomplete") &&
					isRecord(response.incomplete_details) &&
					response.incomplete_details.reason === "max_output_tokens"
				) {
					const usage = responsesUsage(response.usage, ttftMs);
					if (usage?.outputTokens) throw new ResponsesOutputLimitError(usage);
				}
			}
			if (type === "response.incomplete" || type === "response.cancelled") {
				throw new StreamParseError("Responses ended before generation completed.");
			}
			if (type === "response.output_text.delta" || type === "response.refusal.delta") {
				if (typeof payload.delta !== "string") throw new StreamParseError("Invalid Responses text delta.");
				if (payload.delta) {
					markFirst();
					streamed += payload.delta;
					progress.report(new vscode.LanguageModelTextPart(payload.delta));
				}
			}
			if (type !== "response.completed") continue;
			const result = finished(payload.response, requestBody);
			const text = String(result.assistant.content ?? "");
			// VS Code may elide an empty separator before a tool call. The
			// canonical projection treats that single case as absent content.
			const separatorOnly = !text && !!result.assistant.tool_calls?.length && !streamed.trim();
			if (!separatorOnly && !text.startsWith(streamed)) {
				throw new StreamParseError("Responses text differs from the completed reply.");
			}
			markFirst();
			if (text.length > streamed.length) progress.report(new vscode.LanguageModelTextPart(text.slice(streamed.length)));
			for (const call of result.assistant.tool_calls ?? []) {
				checkCancellation();
				progress.report(
					new vscode.LanguageModelToolCallPart(call.id, call.function.name, JSON.parse(call.function.arguments))
				);
			}
			checkCancellation();
			return {
				...result,
				usage: responsesUsage(isRecord(payload.response) ? payload.response.usage : undefined, ttftMs),
			};
		}
		checkCancellation();
		throw new StreamParseError("Responses stream closed before response.completed.");
	} finally {
		// response.completed is terminal, even on connections without a [DONE] marker.
		if (!body.locked) void body.cancel().catch(() => {});
	}
}
