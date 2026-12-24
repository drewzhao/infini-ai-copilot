import type { ThinkingReplayLookupInput, ThinkingReplayStore } from "./thinkingReplayStore";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { createHash } from "node:crypto";
import { openAIReplayPrefix, type ReplayPrefix } from "./replayFingerprint";
import { anthropicReplayPrefix, signedMessagesPrefix } from "./anthropicReplay";
import type { AnthropicMessage, AnthropicRequestBody } from "./anthropic/anthropicTypes";

/** Only digests are persisted, on the successfully completed summary turn. */
export interface CompactionBinding {
	readonly source: string;
	readonly target: string;
	readonly sourceTools?: string;
	readonly ambiguous?: true;
}

export function isCompactionBinding(value: unknown): value is CompactionBinding {
	const binding = value as Partial<CompactionBinding> | undefined;
	const digest = (key: unknown) => typeof key === "string" && /^[0-9a-f]{64}$/.test(key);
	return (
		!!binding &&
		digest(binding.source) &&
		digest(binding.target) &&
		(binding.ambiguous === undefined || binding.ambiguous === true) &&
		(binding.sourceTools === undefined || digest(binding.sourceTools))
	);
}

const introduction =
	"Some of the conversation history has been summarized to free up context.\n\n" +
	"You were originally given instructions from a user over one or more turns. Here were the user messages:\n";
// Observed Copilot 1.151.1 transcript format. These are character limits
// for the list embedded in the summary, unrelated to the model token budget.
const listLimit = 24_000;
const open = "<user_message>\n";
const close = "\n</user_message>";
function renderUser(body: string): string {
	return open + (body.length > listLimit ? body.slice(0, listLimit - 16) + "...<truncated>..." : body) + close;
}

// Copilot keeps the first prompt and a contiguous recent suffix. Never guess
// which intermediate prompts survived if the received list differs.
function projectList(users: string[], omitted: number): string {
	const last = users.length - 1;
	if (last === 0) return users[0];
	let from = last;
	let size = users[0].length + users[last].length;
	while (from > 1 && size + users[from - 1].length + 1 <= listLimit) {
		size += users[--from].length + 1;
	}
	const count = omitted + from - 1;
	const gap = count ? "\n... " + count + " messages omitted ...\n" : "\n";
	return users[0] + gap + users.slice(from).join("\n");
}
const separator = "\n\nHere is a summary of the prior context:\n<summary>\n";

export function isCompactionInstruction(text: string) {
	return (
		text.startsWith("Please create a detailed summary of the conversation so far. The history is being compacted ") &&
		text.endsWith("respond only with the summary text.")
	);
}
export function isCompactedHistory(text: string) {
	return text.startsWith(introduction);
}
export function hasCompactedPrefix(messages: readonly OpenAIChatMessage[]): boolean {
	const header = messages[1];
	return header?.role === "user" && typeof header.content === "string" && isCompactedHistory(header.content);
}

type Binder = (summary: string) => CompactionBinding | undefined;
type SignedContext = Pick<AnthropicRequestBody, "tools" | "system" | "tool_choice">;

function messagesPrefix(messages: readonly AnthropicMessage[], signed?: SignedContext) {
	if (!signed) return anthropicReplayPrefix(messages);
	const prefix = signedMessagesPrefix(signed);
	for (const message of messages) prefix.append(message);
	return prefix.current();
}

function messageText(message: AnthropicMessage) {
	const blocks = message.content;
	if (typeof blocks === "string") return blocks;
	if (blocks.length === 1 && blocks[0].type === "text") return blocks[0].text;
}

// Derive only the host's user list from plain text. The actual source and
// target keys must use the adapter's own projection, including signed blocks.
export function prepareMessagesBinding(
	messages: readonly AnthropicMessage[],
	signed?: SignedContext
): Binder | undefined {
	const instruction = messages.at(-1);
	if (instruction?.role !== "user" || !isCompactionInstruction(messageText(instruction) ?? "")) return;
	const history = messages.slice(0, -1);
	if (!history.length) return;
	const users: OpenAIChatMessage[] = [];
	for (const message of history) {
		if (message.role !== "user") {
			users.push({ role: "assistant" });
			continue;
		}
		if (Array.isArray(message.content) && message.content.every((b) => b.type === "tool_result")) continue;
		const text = messageText(message);
		if (text === undefined) return;
		users.push({ role: "user", content: text });
	}
	return bind(
		[{ role: "system" }, ...users],
		messagesPrefix(history, signed),
		(frame, count) =>
			messagesPrefix(
				[
					{ role: "user", content: [{ type: "text", text: frame }] },
					...history.slice(isCompactedHistory(messageText(history[0]) ?? "") ? 1 : 0).slice(0, count),
				],
				signed
			).historyKey
	);
}

/**
 * Copilot 1.151 sends H and H + a summary instruction concurrently. Its next
 * request can contain the summary followed by the answer to H. Predict the
 * exact replacement prefix, including unchanged system/reminder messages and
 * the host's user-message list. Unknown host formats deliberately miss.
 */
export function prepareCompactionBinding(messages: readonly OpenAIChatMessage[]): Binder | undefined {
	const instruction = messages.at(-1);
	if (
		instruction?.role !== "user" ||
		typeof instruction.content !== "string" ||
		!isCompactionInstruction(instruction.content) ||
		messages[0]?.role !== "system"
	)
		return;
	const history = messages.slice(0, -1);
	const start = hasCompactedPrefix(history) ? 2 : 1;
	return bind(
		history,
		openAIReplayPrefix(history),
		(frame, count) =>
			openAIReplayPrefix([history[0], { role: "user", content: frame }, ...history.slice(start, start + count)])
				.historyKey
	);
}

function bind(
	history: readonly OpenAIChatMessage[],
	prefix: ReplayPrefix,
	targetKey: (frame: string, reminders: number) => string
): Binder | undefined {
	// On later compactions Copilot carries forward the prior user list, including
	// any omission markers. The *entire* prior summary is still part of the
	// source fingerprint. Never follow a chain of summary-to-summary lookups.
	const users: string[] = [];
	let omitted = 0;
	const previous = history[1]?.content;
	if (hasCompactedPrefix(history) && typeof previous === "string") {
		const end = previous.indexOf(separator, introduction.length);
		if (end < 0 || !previous.endsWith("\n</summary>\n")) return;
		const list = previous.slice(introduction.length, end);
		if (!list.startsWith(open) || !list.endsWith(close) || list.length > 64 * 1024) return;
		const parts = list.split(/\n<\/user_message>\n(?:\.\.\. (\d{1,8}) messages omitted \.\.\.\n)?<user_message>\n/);
		for (let i = 0; i < parts.length; i += 2) {
			if (parts[i + 1]) {
				if (i !== 0) return;
				omitted = Number(parts[i + 1]);
			}
			users.push((i ? open : "") + parts[i] + (i + 2 < parts.length ? close : ""));
		}
	}
	const carried = users.length;
	let reminders = 0;
	let leading = true;
	let sawUser = false;
	for (const message of history.slice(carried ? 2 : 1)) {
		if (message.role === "system") return;
		if (message.role !== "user") {
			leading = false;
			continue;
		}
		const text = message.content;
		if (typeof text !== "string" || message.name || message.tool_calls || message.tool_call_id) return;
		if (leading && text.startsWith("<system_reminder>\n") && text.endsWith("\n</system_reminder>")) {
			reminders++;
			continue;
		}
		const timestamp = /^<current_datetime>[^<>\n]+<\/current_datetime>\n\n/.exec(text);
		if (!timestamp) return;
		const body = text.slice(timestamp[0].length);
		if (!body.trim() || /<\/?(?:user_message|summary)>/.test(body)) return;
		// A blocking compaction includes the pending user in its list and
		// also sends that prompt separately. Copilot counts it only once on
		// the next compaction. A repeated prompt after a reply is a new turn.
		const projected = renderUser(body);
		if (!leading || !carried || projected !== users.at(-1)) users.push(projected);
		leading = false;
		sawUser = true;
	}
	if (!sawUser) return;
	const list = projectList(users, omitted);
	return (summary) => {
		if (!summary.trim()) return;
		const target = targetKey(introduction + list + separator + summary + "\n</summary>\n", reminders);
		return { source: prefix.historyKey, sourceTools: prefix.toolHistoryKey, target };
	};
}

// A continuation binds one complete assistant tool group and its ordered results
// to the exact parent. A different call, result or intervening user invalidates it.
// Save digests only. No transcript or serialized incremental hash state is retained.
function link(parent: ReplayPrefix, tail: ReplayPrefix, current: ReplayPrefix): CompactionBinding {
	const target = createHash("sha256")
		.update("tool-continuation-v1")
		.update(parent.historyKey)
		.update(tail.historyKey)
		.digest("hex");
	return { source: current.historyKey, sourceTools: current.toolHistoryKey, target };
}
function complete(ids: string[], results: (string | undefined)[]) {
	const pending = new Set(ids);
	return (
		ids.length > 0 &&
		!pending.has("") &&
		ids.length === pending.size &&
		results.length === ids.length &&
		results.every((id) => !!id && pending.delete(id))
	);
}

export function toolContinuation(
	messages: readonly OpenAIChatMessage[],
	prefixes: Map<number, ReplayPrefix>,
	current: ReplayPrefix
) {
	if (messages.at(-1)?.role !== "tool") return;
	const i = messages.findLastIndex((m) => m.role === "assistant");
	const prev = prefixes.get(i);
	const calls = messages[i]?.tool_calls;
	if (
		!prev ||
		!calls ||
		!complete(
			calls.map((c) => c.id),
			messages.slice(i + 1).map((m) => (m.role === "tool" ? m.tool_call_id : undefined))
		)
	)
		return;
	return link(prev, openAIReplayPrefix(messages.slice(i)), current);
}

export function messagesContinuation(
	messages: readonly AnthropicMessage[],
	prefixes: Map<number, ReplayPrefix>,
	current: ReplayPrefix,
	signed?: SignedContext
) {
	const i = messages.findLastIndex((m) => m.role === "assistant");
	const prev = prefixes.get(i);
	const blocks = messages[i]?.content;
	if (!prev || !Array.isArray(blocks)) return;
	const calls = blocks.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
	const results = messages
		.slice(i + 1)
		.flatMap((m) =>
			m.role === "user" && Array.isArray(m.content)
				? m.content.map((b) => (b.type === "tool_result" ? b.tool_use_id : undefined))
				: [undefined]
		);
	if (!complete(calls, results)) return;
	return link(prev, messagesPrefix(messages.slice(i), signed), current);
}

/** Return an alternate prefix for a retained turn only. Callers must still
 * check the original tool group / visible answer and prefer exact records. */
export function retainedHistory<T extends { role: string }>(
	enabled: boolean,
	store: ThinkingReplayStore,
	scope: Omit<ThinkingReplayLookupInput, "callId">,
	messages: readonly T[],
	prefixes: Map<number, ReplayPrefix>,
	continuation: (
		messages: readonly T[],
		prefixes: Map<number, ReplayPrefix>,
		current: ReplayPrefix
	) => CompactionBinding | undefined
) {
	const first = enabled ? messages.findIndex((m) => m.role === "assistant") : -1;
	const matched = new Map<number, ReplayPrefix>();
	return {
		prefix(index: number) {
			const current = prefixes.get(index);
			if (first < 0 || !current) return;
			if (index === first) return store.retainedPrefix(scope, current.historyKey);
			if (!matched.size) return;
			const link = continuation(messages.slice(0, index), matched, current);
			return link && store.retainedPrefix(scope, link.target, "continuation");
		},
		matchedTool(index: number, source: ReplayPrefix) {
			matched.set(index, source);
		},
	};
}
