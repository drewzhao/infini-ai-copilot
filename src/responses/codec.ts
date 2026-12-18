import type { OpenAIChatMessage, OpenAIToolCall } from "../openai/openaiTypes";
import { buildOpenAIAssistantReplayKey } from "../replayFingerprint";

/**
 * Keep the complete provider items, including phase, IDs, summaries and opaque
 * fields. The visible projection is only a lookup key and a VS Code response.
 */
export interface ResponsesOutputItem {
	readonly type: string;
	readonly [key: string]: unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isContent(part: unknown): boolean {
	return (
		isRecord(part) &&
		((part.type === "output_text" && typeof part.text === "string") ||
			(part.type === "refusal" && typeof part.refusal === "string"))
	);
}

function validArguments(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		return isRecord(JSON.parse(value));
	} catch {
		return false;
	}
}

/** Never admit arbitrary input items (e.g. a system message) as stored model output. */
export function isResponsesOutput(value: unknown): value is ResponsesOutputItem[] {
	if (!Array.isArray(value) || !value.length) return false;
	const calls = new Set<string>();
	for (const item of value) {
		if (!isRecord(item) || (item.status != null && item.status !== "completed")) return false;
		switch (item.type) {
			case "reasoning":
				if (item.encrypted_content != null && typeof item.encrypted_content !== "string") return false;
				if (item.summary != null && !Array.isArray(item.summary)) return false;
				break;
			case "message":
				if (item.role !== "assistant" || !Array.isArray(item.content) || !item.content.every(isContent)) return false;
				break;
			case "function_call":
				if (
					!nonempty(item.call_id) ||
					calls.has(item.call_id) ||
					!nonempty(item.name) ||
					!validArguments(item.arguments)
				)
					return false;
				// Only flat functions are advertised by this adapter.
				if (item.namespace != null && item.namespace !== "") return false;
				calls.add(item.call_id);
				break;
			default:
				return false;
		}
	}
	return true;
}

/**
 * A tool-only reply may acquire an empty content part when the host rebuilds
 * the conversation. Normalize only the visible projection used for lookup.
 * Never trim substantive text or rewrite the original provider output.
 */
export function canonicalResponsesMessage(message: OpenAIChatMessage): OpenAIChatMessage {
	if (message.role !== "assistant") return message;
	const content = message.content;
	if (Array.isArray(content) && !content.every((part) => part.type === "text")) return message;
	const text = Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : content;
	const calls = message.tool_calls?.length ? message.tool_calls : undefined;
	const canonical: OpenAIChatMessage = {
		...message,
		content: calls && !text?.trim() ? undefined : text || undefined,
	};
	if (!calls) delete canonical.tool_calls;
	return canonical;
}

/** Project validated outputs into the same representation as OpenaiApi.convertMessages. */
export function responsesAssistant(output: readonly ResponsesOutputItem[]): OpenAIChatMessage {
	const texts: string[] = [];
	const calls: OpenAIToolCall[] = [];
	for (const item of output) {
		if (item.type === "message") {
			for (const part of item.content as Array<Record<string, string>>) {
				texts.push(part.type === "refusal" ? part.refusal : part.text);
			}
		} else if (item.type === "function_call") {
			calls.push({
				id: item.call_id as string,
				type: "function",
				function: { name: item.name as string, arguments: item.arguments as string },
			});
		}
	}
	return canonicalResponsesMessage({
		role: "assistant",
		content: texts.join(""),
		...(calls.length ? { tool_calls: calls } : {}),
	});
}

export type ResponsesLookup = (
	assistant: OpenAIChatMessage,
	index: number
) => readonly ResponsesOutputItem[] | undefined;

function matchesAssistant(message: OpenAIChatMessage, items: readonly ResponsesOutputItem[]): boolean {
	if (!isResponsesOutput(items)) return false;
	const projected = responsesAssistant(items);
	return (
		!!(projected.content || projected.tool_calls?.length) &&
		buildOpenAIAssistantReplayKey("", projected) === buildOpenAIAssistantReplayKey("", message)
	);
}

/**
 * The caller binds lookup to the account, endpoint, conversation and history.
 * On misses, rebuild only visible messages and functions. Never copy a different
 * transport's reasoning_content, cache_control or reasoning_details into input.
 */
export function responsesInput(messages: readonly OpenAIChatMessage[], lookup?: ResponsesLookup): unknown[] {
	const input: unknown[] = [];
	for (const [index, raw] of messages.entries()) {
		const message = canonicalResponsesMessage(raw);
		const { role, content } = message;
		if (role === "assistant") {
			const saved = lookup?.(message, index);
			if (saved && matchesAssistant(message, saved)) {
				input.push(...saved);
				continue;
			}
		}
		if (role === "tool") {
			if (!message.tool_call_id) throw new Error("A Responses tool result is missing its call ID.");
			input.push({
				type: "function_call_output",
				call_id: message.tool_call_id,
				output: typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""),
			});
			continue;
		}
		if (Array.isArray(content) && role === "user") {
			const parts = content.map((part) => {
				if (part.type === "image_url" && part.image_url?.url) {
					return { type: "input_image", image_url: part.image_url.url, detail: "auto" };
				}
				return { type: "input_text", text: part.text ?? "" };
			});
			if (parts.length) input.push({ role, content: parts });
		} else {
			const text = typeof content === "string" ? content : content?.map((part) => part.text ?? "").join("");
			if (text) input.push({ role, content: text });
		}
		if (role === "assistant") {
			for (const call of message.tool_calls ?? []) {
				input.push({
					type: "function_call",
					call_id: call.id,
					name: call.function.name,
					arguments: call.function.arguments,
				});
			}
		}
	}
	return input;
}
