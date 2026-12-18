import type { AnthropicMessage } from "./anthropic/anthropicTypes";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import {
	normalizeToolArguments,
	type ReplayPrefix,
	toolAssistantTextKey,
	toolInventoryKind,
} from "./replayFingerprint";

type Message = OpenAIChatMessage | AnthropicMessage;
type Search = { id: string; args: unknown; textKey: string; result: string };
const searchName = "tool_search_tool";

function singleText(value: Message["content"]) {
	if (typeof value === "string") return value;
	if (value?.length === 1 && value[0].type === "text") return value[0].text;
}

function searchPair(call: Message, reply: Message): Search | undefined {
	if (call.role !== "assistant") return;
	if ("tool_calls" in call && call.tool_calls?.length === 1 && reply.role === "tool") {
		const tool = call.tool_calls[0];
		const result = singleText(reply.content);
		if (!result || tool.function.name !== searchName || !tool.id || reply.tool_call_id !== tool.id) return;
		const text = typeof call.content === "string" ? call.content : call.content?.map((p) => p.text ?? "").join("");
		return {
			id: tool.id,
			args: normalizeToolArguments(tool.function.arguments),
			textKey: toolAssistantTextKey(text ?? ""),
			result,
		};
	}
	if (
		!Array.isArray(call.content) ||
		reply.role !== "user" ||
		!Array.isArray(reply.content) ||
		reply.content.length !== 1
	)
		return;
	const uses = call.content.filter((b) => b.type === "tool_use");
	const block = reply.content[0];
	if (uses.length !== 1 || block.type !== "tool_result" || block.is_error) return;
	const tool = uses[0];
	if (tool.name !== searchName || !tool.id || tool.id !== block.tool_use_id) return;
	const result = singleText(block.content);
	if (!result) return;
	const text = call.content.map((b) => (b.type === "text" ? b.text : "")).join("");
	return { id: tool.id, args: tool.input, textKey: toolAssistantTextKey(text), result };
}

// Copilot moves activated built-ins from other_tool_ids to the active tool set.
// Never infer a change to a server, prefix, or MCP tool. This candidate must
// reproduce the locally recorded search call before it can authorize any replay.
function previousInventory(text: string, result: string): string | undefined {
	const header = /^Loaded ([1-9]\d*) matching tool\(s\) for the next step:\r?\n/.exec(result);
	if (!header || !result.startsWith("- ", header[0].length)) return;
	const names = Array.from(result.matchAll(/^- ([\w.-]+): /gm), (m) => m[1]);
	if (names.length !== Number(header[1])) return;
	const activated = new Set(names);
	const separator = "\nother_tool_ids:\n";
	const parts = text.split(separator);
	if (parts.length !== 2) return;
	const current = Array.from(parts[1].matchAll(/^- "([^"<>]+)"$/gm), (m) => m[1]);
	const merged = [...current, ...names].sort((a, b) => a.localeCompare(b));
	if (new Set(merged).size !== merged.length) return;
	const lines = (ids: string[]) => ids.map((id) => '- "' + id + '"').join("\n");
	if (lines(merged.filter((id) => !activated.has(id))) !== lines(current)) return;
	return parts[0] + separator + lines(merged) + "\n</system_reminder>";
}

function withMoved(original: ReplayPrefix, candidate: ReplayPrefix): ReplayPrefix {
	return {
		...original,
		relocatedHistoryKey: candidate.relocatedHistoryKey,
		relocatedToolHistoryKey: candidate.relocatedToolHistoryKey,
	};
}

/** Only the digest input changes. Keep the actual messages and all exact keys intact. */
export function restoreSearchPrefixes<T extends Message>(
	messages: readonly T[],
	prefixes: Map<number, ReplayPrefix>,
	build: (messages: readonly T[], prefixes?: Map<number, ReplayPrefix>) => ReplayPrefix,
	verified: (prefix: ReplayPrefix, search: Search) => boolean
): ReplayPrefix | undefined {
	let search: Search | undefined;
	let at = -1;
	for (const i of prefixes.keys()) {
		if (!messages[i + 1]) continue;
		const pair = searchPair(messages[i], messages[i + 1]);
		if (!pair || !pair.result.startsWith("Loaded ")) continue;
		// More than one activation would require a verified chain of inventory changes.
		if (search) return;
		search = pair;
		at = i;
	}
	if (!search) return;
	const lists = messages.flatMap((m, i) => {
		if (
			m.role !== "user" ||
			("name" in m && m.name) ||
			("tool_call_id" in m && m.tool_call_id) ||
			("tool_calls" in m && m.tool_calls?.length)
		)
			return [];
		const text = singleText(m.content);
		return text && toolInventoryKind(text) ? [{ i, m, text }] : [];
	});
	const last = lists.at(-1);
	if (!last || lists.length > 2 || last.i <= at + 1 || toolInventoryKind(last.text) !== "mcp") return;
	const old = previousInventory(last.text, search.result);
	if (!old) return;
	const first = lists.length === 2 ? lists[0] : undefined;
	if (first && (first.i >= at || first.text !== old)) return;

	const prior = new Map<number, ReplayPrefix>();
	const history = messages.slice(0, at);
	if (!first) {
		const content = typeof last.m.content === "string" ? old : [{ type: "text", text: old }];
		history.push({ ...last.m, content });
	}
	const before = build(history, prior);
	const proof = withMoved(prefixes.get(at)!, before);
	if (!proof.relocatedToolHistoryKey || !verified(proof, search)) return;
	for (const [idx, candidate] of prior) prefixes.set(idx, withMoved(prefixes.get(idx)!, candidate));
	prefixes.set(at, proof);
	if (!first) return;

	// In the live session both lists can be present. After restart Copilot
	// keeps only the last one, so bind subsequent turns to that list.
	const following = new Map<number, ReplayPrefix>();
	const end = build(
		messages.filter((_, i) => i !== first.i),
		following
	);
	for (const [idx, candidate] of following) {
		if (idx + 1 > at + 1) prefixes.set(idx + 1, withMoved(prefixes.get(idx + 1)!, candidate));
	}
	return withMoved(build(messages), end);
}
