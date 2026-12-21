import type { NativeOutputCodec } from "../nativeReplay";
import type { OpenAIChatMessage, OpenAIToolCall } from "../openai/openaiTypes";
import { canonicalAssistantMessage } from "../replayFingerprint";
import { vertexImagePart } from "./vertexOptions";
import type {
	VertexContent,
	VertexFunctionResponsePart,
	VertexInlineDataPart,
	VertexModelPart,
	VertexOutput,
	VertexPart,
	VertexRequestBody,
	VertexTextPart,
} from "./vertexTypes";

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function validName(name: unknown): name is string {
	return typeof name === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(name);
}

export function validateGeminiRequest(body: VertexRequestBody): void {
	if (!body.contents.length) throw new Error("Empty Gemini request. Enter a prompt.");
	if (body.contents.at(-1)?.role !== "user")
		throw new Error("Gemini requests must end with a user message or tool results.");
	for (const message of body.contents) {
		if (!message.parts.some((part) => !("text" in part) || part.text.trim() || part.thoughtSignature))
			throw new Error("Empty Gemini message. Enter a prompt or attach an image.");
		for (const part of message.parts) {
			if (
				("functionCall" in part && !validName(part.functionCall.name)) ||
				("functionResponse" in part && !validName(part.functionResponse.name))
			)
				throw new Error("Invalid Gemini tool name in conversation history.");
		}
	}
	const names = new Set<string>();
	for (const tool of body.tools ?? []) {
		for (const { name } of tool.functionDeclarations) {
			if (!validName(name))
				throw new Error("Invalid Gemini tool name. Use 1–128 letters, digits, underscores, dots, colons or hyphens.");
			if (names.has(name)) throw new Error("Duplicate Gemini tool name. Give each tool a unique name.");
			names.add(name);
		}
	}
}

export class GeminiHistorySignatureError extends Error {
	constructor() {
		super(
			"Missing Gemini tool call signature. This request was not sent. Check earlier tool results before starting a new chat."
		);
		this.name = "GeminiHistorySignatureError";
	}
}

// Limit history to the model parts this adapter understands. Never attach a
// signature to another part, including the other calls in a parallel group.
export function isModelPart(part: unknown): part is VertexModelPart {
	if (!isRecord(part)) return false;
	if ("thoughtSignature" in part && !nonempty(part.thoughtSignature)) return false;
	if ("functionCall" in part) {
		const call = part.functionCall;
		return (
			Object.keys(part).every((k) => k === "functionCall" || k === "thoughtSignature") &&
			isRecord(call) &&
			validName(call.name) &&
			(call.id === undefined || nonempty(call.id)) &&
			(call.args === undefined || isRecord(call.args)) &&
			!call.partialArgs &&
			!call.willContinue
		);
	}
	if ("text" in part)
		return (
			typeof part.text === "string" &&
			(part.thought === undefined || typeof part.thought === "boolean") &&
			Object.keys(part).every((k) => ["text", "thought", "thoughtSignature"].includes(k))
		);
	return Object.keys(part).length === 1 && nonempty(part.thoughtSignature);
}

export const vertexCodec: NativeOutputCodec<VertexOutput> = {
	carrier: "vertex_parts",
	transport: "vertex",
	protocol: "Gemini",
	valid(value): value is VertexOutput[] {
		if (!Array.isArray(value)) return false;
		const handles = new Set<string>();
		const ids = new Set<string>();
		let visible = false;
		for (const entry of value) {
			if (!isRecord(entry) || !isModelPart(entry.part)) return false;
			const { part, callId } = entry;
			if ("functionCall" in part) {
				if (!nonempty(callId) || handles.has(callId)) return false;
				handles.add(callId);
				const id = part.functionCall.id;
				if (id && ids.has(id)) return false;
				if (id) ids.add(id);
			} else {
				if (callId !== undefined) return false;
				if ("text" in part && !part.thought && part.text.trim()) visible = true;
			}
		}
		return visible || handles.size > 0;
	},
	project(output) {
		const calls: OpenAIToolCall[] = [];
		const text: string[] = [];
		for (const { part, callId } of output) {
			if ("functionCall" in part && callId) {
				const { name, args } = part.functionCall;
				calls.push({ id: callId, type: "function", function: { name, arguments: JSON.stringify(args ?? {}) } });
			} else if ("text" in part && !part.thought) text.push(part.text);
		}
		return canonicalAssistantMessage({ role: "assistant", content: text.join(""), tool_calls: calls });
	},
	canonical: canonicalAssistantMessage,
	hasReasoning: (output) => output.some(({ part }) => !!part.thoughtSignature),
};

type Lookup = (message: OpenAIChatMessage, index: number) => readonly VertexOutput[] | undefined;

// Tool result messages may be split across VS Code messages and arrive in
// completion order. Canonicalize them before fingerprinting and sending.
export function vertexHistory(messages: readonly OpenAIChatMessage[]): OpenAIChatMessage[] {
	const history: OpenAIChatMessage[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = canonicalAssistantMessage(messages[i]);
		if (message.role === "tool") throw new Error("Orphan Gemini tool result. Start a new chat.");
		history.push(message);
		if (message.role !== "assistant") continue;
		// The host may split a single model turn into text and call parts.
		// The complete projection still has to match the stored digest.
		const calls = [...(message.tool_calls ?? [])];
		while (
			messages[i + 1]?.role === "assistant" &&
			messages[i + 1].tool_calls?.length &&
			!canonicalAssistantMessage(messages[i + 1]).content
		) {
			calls.push(...messages[++i].tool_calls!);
		}
		if (!calls.length) continue;
		message.tool_calls = calls;
		const results = new Map<string, OpenAIChatMessage>();
		while (messages[i + 1]?.role === "tool") {
			const result = messages[++i];
			const id = result.tool_call_id;
			if (!id || results.has(id)) throw new Error("Missing or duplicate Gemini tool result ID. Start a new chat.");
			results.set(id, result);
		}
		for (const call of calls) {
			const result = results.get(call.id);
			if (!result) throw new Error("Incomplete Gemini tool results. Retry the tool call in a new chat.");
			history.push(result);
			results.delete(call.id);
		}
		if (results.size) throw new Error("Unmatched Gemini tool result. Start a new chat.");
	}
	return history;
}

function userParts(message: OpenAIChatMessage): Array<VertexInlineDataPart | VertexTextPart> {
	if (typeof message.content === "string") return [{ text: message.content }];
	const parts: Array<VertexInlineDataPart | VertexTextPart> = [];
	for (const item of message.content ?? []) {
		if (item.type === "text") {
			if (item.text) parts.push({ text: item.text });
		} else {
			const match = /^data:([^,]+);base64,([A-Za-z0-9+/=]+)$/.exec(item.image_url?.url ?? "");
			const part = match && vertexImagePart(match[1], Buffer.from(match[2], "base64"));
			if (!part) throw new Error("Unsupported Gemini image. Use PNG, JPEG or WebP.");
			parts.push(part);
		}
	}
	return parts;
}

// Only the structured response refers to these attachments. Never promote
// tool data to a user prompt or let text supplied by a tool inject a URI.
function resultPart(
	message: OpenAIChatMessage,
	name: string,
	id: string | undefined,
	resultIndex: number
): VertexFunctionResponsePart {
	const parts: NonNullable<VertexFunctionResponsePart["functionResponse"]["parts"]> = [];
	const content: Array<string | { $ref: string }> = [];
	for (const part of userParts(message)) {
		if ("text" in part) content.push(part.text);
		else {
			const { inlineData } = part;
			if (!["image/png", "image/jpeg", "image/webp"].includes(inlineData.mimeType))
				throw new Error("Unsupported Gemini tool image. Use PNG, JPEG or WebP.");
			const displayName = `result-${resultIndex}-${parts.length}.${inlineData.mimeType.slice(6)}`;
			parts.push({ inlineData: { ...inlineData, displayName } });
			content.push({ $ref: displayName });
		}
	}
	return {
		functionResponse: {
			name,
			...(id ? { id } : {}),
			response: { name, content: parts.length ? content : content.join("") },
			...(parts.length ? { parts } : {}),
		},
	};
}

export function vertexContents(messages: readonly OpenAIChatMessage[], lookup?: Lookup, requireSignatures = false) {
	const contents: VertexContent[] = [],
		system: VertexTextPart[] = [];
	const lastUser = messages.findLastIndex((m) => m.role === "user");
	let resultIndex = 0;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "system") {
			if (typeof message.content === "string" && message.content) system.push({ text: message.content });
			continue;
		}
		if (message.role === "user") {
			contents.push({ role: "user", parts: userParts(message) });
			continue;
		}
		if (message.role !== "assistant") throw new Error("Unexpected Gemini tool history.");
		const saved = lookup?.(message, index);
		const calls = message.tool_calls ?? [];
		const parts: VertexModelPart[] = saved
			? saved.map((s) => s.part)
			: [
					...(typeof message.content === "string" && message.content ? [{ text: message.content }] : []),
					...calls.map((c) => ({ functionCall: { name: c.function.name, args: JSON.parse(c.function.arguments) } })),
				];
		contents.push({ role: "model", parts });
		if (!calls.length) continue;
		const originals = parts.filter((part) => "functionCall" in part);
		if (requireSignatures && index > lastUser && !originals[0]?.thoughtSignature) {
			throw new GeminiHistorySignatureError();
		}
		const responses: VertexPart[] = [];
		for (const [position, call] of calls.entries()) {
			const result = messages[++index];
			const original = originals[position]?.functionCall;
			if (
				!original ||
				original.name !== call.function.name ||
				result?.role !== "tool" ||
				result.tool_call_id !== call.id
			)
				throw new Error("Mismatched Gemini tool history. Start a new chat.");
			const { name, id } = original;
			responses.push(resultPart(result, name, id, resultIndex++));
		}
		contents.push({ role: "user", parts: responses });
	}
	return { contents, ...(system.length ? { systemInstruction: { parts: system } } : {}) };
}
