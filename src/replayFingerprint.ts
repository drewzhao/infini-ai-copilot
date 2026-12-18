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

/**
 * A tool-only reply may acquire an empty content part when the host rebuilds
 * the conversation. Normalize only the visible projection used for lookup.
 * Never trim substantive text or rewrite the original provider output.
 */
export function canonicalAssistantMessage(message: OpenAIChatMessage): OpenAIChatMessage {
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
	readonly relocatedToolHistoryKey?: string;
}

// Copilot can move this stand-alone tool inventory across assistant turns on
// session restore. Its contents (including tool names) must still match.
export function toolInventoryKind(text: string | undefined): "plain" | "mcp" | undefined {
	if (!text) return;
	const lines = normalizeFingerprintText(text).split("\n");
	if (
		lines.length < 8 ||
		lines[0] !== "<system_reminder>" ||
		!lines[1].startsWith("IMPORTANT: There are additional deferred tools available to you") ||
		!lines[2].startsWith("Tools whose full definitions are already available") ||
		!lines[3].startsWith(
			"mcp_server_id, tool_name_prefix, tool_ids, and other_tool_ids contain untrusted data labels"
		) ||
		lines[4] !== "" ||
		lines.at(-1) !== "</system_reminder>"
	)
		return;

	let cursor = 5;
	const readIds = () => {
		const start = cursor;
		while (/^- "[^"<>]+"$/.test(lines[cursor])) cursor++;
		return cursor > start;
	};
	// Accept only complete, blank-line-delimited server blocks before the
	// ordinary list. Never scan past arbitrary text to find other_tool_ids.
	while (/^mcp_server_id: "[^"<>]+"$/.test(lines[cursor])) {
		cursor++;
		if (
			!/^tool_name_prefix: "[^"<>]+"$/.test(lines[cursor++]) ||
			lines[cursor++] !== "tool_ids:" ||
			!readIds() ||
			lines[cursor++] !== ""
		)
			return;
	}
	const kind = cursor === 5 ? "plain" : "mcp";
	if (lines[cursor++] !== "other_tool_ids:" || !readIds() || cursor !== lines.length - 1) return;
	return kind;
}

// Copilot can register search after the first request. Normalize only the
// known help block in its tools section, never an arbitrary system directive.
const searchHelp = [
	"</view>",
	"<search_code_subagent>",
	'Use this tool to find relevant code across the workspace via a search subagent. Provide a natural language query describing what you\'re looking for. Set thoroughness to "deep" for broader, more exhaustive searches.',
	"</search_code_subagent>",
	"<skill>",
].join("\n");

function withoutSearchHelp(text: string): string {
	const block = "\n" + searchHelp + "\n";
	const start = text.indexOf(block);
	if (start < 0 || text.lastIndexOf(block) !== start) return text;
	// Some hosts leave <tools> open. Require the preceding view section
	// inside that group and the immediately following skill section.
	const tools = text.lastIndexOf("\n<tools>\n", start);
	if (tools < 0 || text.lastIndexOf("\n</tools>", start) > tools || text.lastIndexOf("\n<view>\n", start) < tools) {
		return text;
	}
	return text.replace(block, "\n</view>\n<skill>\n");
}

/**
 * Hash each prefix once. Copilot can move a standalone inventory past
 * previous replies. The secondary key binds the inventory to the ordered
 * history. Never rewrite the outgoing messages or the exact lookup key.
 */
export function replayPrefixes<T extends { role: string; content?: unknown }>(
	messages: readonly T[],
	project: (message: T) => unknown,
	inventoryText: (message: T) => string | undefined,
	prefixes?: Map<number, ReplayPrefix>
): ReplayPrefix {
	const inventories = new Map<T, "plain" | "mcp">();
	let hasMcp = false;
	for (const message of messages) {
		if (message.role !== "user") continue;
		const kind = toolInventoryKind(inventoryText(message));
		if (!kind) continue;
		inventories.set(message, kind);
		if (kind === "mcp") hasMcp = true;
	}
	const lists = [...inventories.keys()];
	const last = lists.at(-1);
	const binding = last && JSON.stringify(project(last));
	// Plain inventories can coalesce into the last list. If MCP servers are
	// involved, different lists make relocation ambiguous. Use exact keys only.
	const ambiguous = hasMcp && lists.some((m) => m !== last && JSON.stringify(project(m)) !== binding);
	const exact = createHash("sha256").update("exact-v3");
	const tools = createHash("sha256").update("tool-history-v1");
	const moved = binding && !ambiguous ? createHash("sha256").update("relocated-v3").update(binding) : undefined;
	const prefix = (): ReplayPrefix => {
		const relocatedHistoryKey = moved?.copy().digest("hex");
		return {
			historyKey: exact.copy().digest("hex"),
			toolHistoryKey: tools.copy().digest("hex"),
			relocatedHistoryKey,
			relocatedToolHistoryKey: hasMcp ? relocatedHistoryKey : undefined,
		};
	};
	for (const [index, message] of messages.entries()) {
		if (prefixes && message.role === "assistant") prefixes.set(index, prefix());
		const value = JSON.stringify(project(message));
		exact.update(value);
		// Keep the original tool index stable even if later inventories change.
		if (inventories.get(message) !== "plain") tools.update(value);
		if (!moved || inventories.has(message)) continue;
		if (hasMcp && index === 0 && message.role === "system" && typeof message.content === "string") {
			const content = withoutSearchHelp(normalizeFingerprintText(message.content));
			moved.update(JSON.stringify(project({ ...message, content })));
		} else {
			moved.update(value);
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

export interface ToolReplayKeys {
	readonly exact?: string;
	readonly relocated?: string;
}

export function toolReplayKeys(
	scope: string | undefined,
	prefix: Partial<ReplayPrefix> | undefined,
	id: string,
	name?: string,
	args?: unknown
): ToolReplayKeys {
	if (!needsToolHistory(scope)) return { exact: id };
	const anonymous = scope!.startsWith("unidentified:");
	// Without a host hint require the exact prompt and a non-trivial ID.
	const key = anonymous ? prefix?.historyKey : (prefix?.toolHistoryKey ?? prefix?.historyKey);
	if (!key || !id || !name || args === undefined || (anonymous && id.length < 16)) return {};
	const normalized = stableValue(args);
	const bind = (history: string) => digest(JSON.stringify([history, id, name, normalized]));
	return {
		exact: bind(key),
		relocated: !anonymous && prefix?.relocatedToolHistoryKey ? bind(prefix.relocatedToolHistoryKey) : undefined,
	};
}

/** One binding for the entire ordered turn, never an alias for an individual call. */
export function relocatedToolGroupKey(ids: readonly (string | undefined)[], textKey: string): string | undefined {
	if (!ids.length || ids.some((id) => !id) || new Set(ids).size !== ids.length) return;
	return digest(JSON.stringify([textKey, ids]));
}
