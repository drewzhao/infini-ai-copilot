import { createHash } from "crypto";
import type { OpenAIChatMessage } from "./openai/openaiTypes";

function digest(input: string): string {
	return createHash("sha256").update(input).digest("hex");
}

function normalizeFingerprintText(input: string): string {
	return input.replace(/\r\n?/g, "\n");
}

/** VS Code can coalesce streamed text parts or omit an all-whitespace part. */
export function toolAssistantTextKey(text: string): string {
	return digest(text.trim() ? normalizeFingerprintText(text) : "");
}

export function stableValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(stableValue);
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, entryValue]) => [key, stableValue(entryValue)])
		);
	}
	return value;
}

export function normalizeToolArguments(input: string): unknown {
	try {
		return stableValue(JSON.parse(input));
	} catch {
		return normalizeFingerprintText(input);
	}
}

function canonicalOpenAIMessage(message: OpenAIChatMessage): Record<string, unknown> {
	const content =
		typeof message.content === "string"
			? normalizeFingerprintText(message.content)
			: Array.isArray(message.content)
				? message.content.map((part) => ({
						type: part.type,
						...(typeof part.text === "string" ? { text: normalizeFingerprintText(part.text) } : {}),
						...(part.image_url?.url ? { imageUrlDigest: digest(part.image_url.url) } : {}),
					}))
				: undefined;
	return {
		role: message.role,
		...(content !== undefined ? { content } : {}),
		...(message.name ? { name: message.name } : {}),
		...(message.tool_call_id ? { toolCallId: message.tool_call_id } : {}),
		...(message.tool_calls
			? {
					toolCalls: message.tool_calls.map((toolCall) => ({
						id: toolCall.id,
						type: toolCall.type,
						name: toolCall.function.name,
						arguments: normalizeToolArguments(toolCall.function.arguments),
					})),
				}
			: {}),
	};
}

export function buildOpenAIAssistantReplayKey(historyKey: string, assistantMessage: OpenAIChatMessage): string {
	return digest(JSON.stringify({ historyKey, assistant: canonicalOpenAIMessage(assistantMessage) }));
}

export interface ReplayPrefix {
	readonly historyKey: string;
	readonly relocatedHistoryKey?: string;
	readonly toolHistoryKey: string;
}

// Copilot can move this stand-alone tool inventory across assistant turns on
// session restore. Its contents (including tool names) must still match.
function isToolInventory(text: string | undefined): boolean {
	if (!text) return false;
	const lines = normalizeFingerprintText(text).split("\n");
	return (
		lines.length >= 8 &&
		lines[0] === "<system_reminder>" &&
		lines[1].startsWith("IMPORTANT: There are additional deferred tools available to you") &&
		lines[2].startsWith("Tools whose full definitions are already available") &&
		lines[3].startsWith(
			"mcp_server_id, tool_name_prefix, tool_ids, and other_tool_ids contain untrusted data labels"
		) &&
		lines[4] === "" &&
		lines[5] === "other_tool_ids:" &&
		lines[lines.length - 1] === "</system_reminder>" &&
		lines.slice(6, -1).every((line) => /^- "[^"<>]+"$/.test(line))
	);
}

/**
 * Hash each prefix once. Copilot can coalesce several tool inventories into
 * the last one on reload, moving it past earlier replies. Require that last
 * inventory to match and retain every non-inventory message verbatim in
 * the secondary index. Never alter the actual prompt or tool order.
 */
export function replayPrefixes<T extends { role: string }>(
	messages: readonly T[],
	project: (message: T) => unknown,
	inventoryText: (message: T) => string | undefined,
	prefixes?: Map<number, ReplayPrefix>
): ReplayPrefix {
	const inventories = new Set(messages.filter((m) => m.role === "user" && isToolInventory(inventoryText(m))));
	const inventory = [...inventories].at(-1);
	const exact = createHash("sha256").update("exact-v3");
	// A tool ID may be reused after undo. Bind it to the observable branch.
	// Copilot repositions its standalone inventory on restart. Never discard
	// other reminders, user messages, tool inputs or results.
	const tools = createHash("sha256").update("tool-history-v1");
	const moved = inventory
		? createHash("sha256")
				.update("relocated-v3")
				.update(JSON.stringify(project(inventory)))
		: undefined;
	const prefix = (): ReplayPrefix => ({
		historyKey: exact.copy().digest("hex"),
		toolHistoryKey: tools.copy().digest("hex"),
		relocatedHistoryKey: moved?.copy().digest("hex"),
	});
	for (const [index, message] of messages.entries()) {
		if (prefixes && message.role === "assistant") prefixes.set(index, prefix());
		const value = JSON.stringify(project(message));
		exact.update(value);
		if (!inventories.has(message)) {
			tools.update(value);
			moved?.update(value);
		}
	}
	return prefix();
}

export function openAIReplayPrefix(
	messages: readonly OpenAIChatMessage[],
	prefixes?: Map<number, ReplayPrefix>
): ReplayPrefix {
	return replayPrefixes(
		messages,
		canonicalOpenAIMessage,
		(m) => {
			if (m.name || m.tool_calls?.length || m.tool_call_id) return undefined;
			return typeof m.content === "string"
				? m.content
				: m.content?.length === 1 && m.content[0].type === "text"
					? m.content[0].text
					: undefined;
		},
		prefixes
	);
}

export function buildOpenAIReplayHistoryKey(messages: readonly OpenAIChatMessage[]): string {
	return openAIReplayPrefix(messages).historyKey;
}

/** All scopes emitted by createReplayScope bind calls to their visible history. */
export function needsToolHistory(scope: string | undefined): boolean {
	return !!scope && /^(?:v3|memory|unidentified):[0-9a-f]{64}$/.test(scope);
}

export function toolReplayId(
	scope: string | undefined,
	historyKey: string | undefined,
	id: string,
	name?: string,
	args?: unknown,
	toolHistoryKey?: string
): string | undefined {
	if (!needsToolHistory(scope)) return id;
	const anonymous = scope!.startsWith("unidentified:");
	// Without a host hint require the exact prompt and a non-trivial ID.
	const prefix = anonymous ? historyKey : (toolHistoryKey ?? historyKey);
	if (!prefix || !id || !name || args === undefined || (anonymous && id.length < 16)) return undefined;
	return digest(JSON.stringify([prefix, id, name, stableValue(args)]));
}
