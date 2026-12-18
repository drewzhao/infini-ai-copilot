import type { AnthropicMessage } from "./anthropic/anthropicTypes";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import {
	normalizeToolArguments,
	type ReplayPrefix,
	toolAssistantTextKey,
	toolInventoryKind,
} from "./replayFingerprint";

type Message = OpenAIChatMessage | AnthropicMessage;
type Call = { id: string; name: string; input: unknown };
export type SearchGroup = { calls: readonly Call[]; textKey: string };
type Search = SearchGroup & { result: string; lastResult: number };
const searchName = "tool_search_tool";

function singleText(value: Message["content"]) {
	if (typeof value === "string") return value;
	if (value?.length === 1 && value[0].type === "text") return value[0].text;
}

// Calls must match the recorded order. Results can finish in a different
// order, but must cover exactly those calls with no intervening messages.
function searchTurn(messages: readonly Message[], at: number): Search | undefined {
	const call = messages[at];
	if (call.role !== "assistant") return;
	const chat = "tool_calls" in call && call.tool_calls;
	const uses = Array.isArray(call.content) ? call.content.filter((b) => b.type === "tool_use") : [];
	if (chat ? !chat.some((t) => t.function.name === searchName) : !uses.some((t) => t.name === searchName)) return;
	const calls = chat
		? chat.map((t) => ({
				id: t.id,
				name: t.function.name,
				input: normalizeToolArguments(t.function.arguments),
			}))
		: uses;
	const searches = calls.filter((t) => t.name === searchName);
	const pending = new Set(calls.map((t) => t.id));
	if (searches.length !== 1 || pending.size !== calls.length || calls.some((t) => !t.id)) return;

	const searchId = searches[0].id;
	let result: string | undefined;
	let lastResult = at;
	for (let i = at + 1; i < messages.length; i++) {
		const reply = messages[i];
		if (chat) {
			if (reply.role !== "tool") break;
			if (!reply.tool_call_id || !pending.delete(reply.tool_call_id)) return;
			if (reply.tool_call_id === searchId) result = singleText(reply.content);
		} else {
			if (
				reply.role !== "user" ||
				!Array.isArray(reply.content) ||
				!reply.content.some((b) => b.type === "tool_result")
			)
				break;
			for (const block of reply.content) {
				if (block.type !== "tool_result" || !pending.delete(block.tool_use_id)) return;
				if (block.tool_use_id === searchId && !block.is_error) result = singleText(block.content);
			}
		}
		lastResult = i;
	}
	if (pending.size || !result?.startsWith("Loaded ")) return;
	const text =
		typeof call.content === "string"
			? call.content
			: call.content?.map((b) => (b.type === "text" ? b.text : "")).join("");
	return { calls, textKey: toolAssistantTextKey(text ?? ""), result, lastResult };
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
	verified: (prefix: ReplayPrefix, group: SearchGroup, index: number) => boolean
): ReplayPrefix | undefined {
	let search: Search | undefined;
	let at = -1;
	for (const i of prefixes.keys()) {
		const pair = searchTurn(messages, i);
		if (!pair) continue;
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
	if (!last || lists.length > 2 || last.i <= search.lastResult || toolInventoryKind(last.text) !== "mcp") return;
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
	if (!proof.relocatedToolHistoryKey || !verified(proof, search, at)) return;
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
		if (idx + 1 > search.lastResult) prefixes.set(idx + 1, withMoved(prefixes.get(idx + 1)!, candidate));
	}
	return withMoved(build(messages), end);
}
