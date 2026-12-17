import assert from "assert/strict";
import type { AnthropicMessage, AnthropicToolUseBlock } from "./anthropic/anthropicTypes";
import {
	anthropicReplayPrefix,
	buildAnthropicReplayHistoryKey,
	isStoredAnthropicThinkingBlock,
	restoreAnthropicBlocks,
} from "./anthropicReplay";
import { resolveReasoningDialectProfile } from "./reasoningDialect";
import { applyAnthropicThinkingReplay, decideThinkingReplayRequest } from "./thinkingReplay";
import { MemoryThinkingReplayStorage, ThinkingReplayStore } from "./thinkingReplayStore";

const modelId = "glm-5.4";
const profile = resolveReasoningDialectProfile({ modelId, transport: "anthropic" });
const replayScopeKey = "v3:" + "a".repeat(64);
const history: AnthropicMessage[] = [{ role: "user", content: "question" }];
const assistant: AnthropicMessage = { role: "assistant", content: "answer" };
const messages = [...history, assistant];
const options = {
	modelId,
	replayScopeKey,
	profileId: profile.id,
	transport: profile.transport,
	carrier: "anthropic_thinking_block" as const,
	captureAssistantMessages: true,
	historyKey: buildAnthropicReplayHistoryKey(history),
};

async function recordReply(store: ThinkingReplayStore, signature?: string) {
	const turn = store.beginTurn(options);
	if (signature) {
		store.appendAnthropicBlock(turn.turnId, { type: "thinking", index: 0, thinking: "private", signature });
	}
	store.appendAssistantContent(turn.turnId, "answer");
	await store.commit(turn.turnId);
}

describe("Anthropic replay identities", () => {
	it("ignores moving cache breakpoints and injected thinking but retains real tool arguments and results", () => {
		const sample = (param: string, output: string): AnthropicMessage[] => [
			{ role: "assistant", content: [{ type: "tool_use", name: "lookup", id: "c", input: { cache_control: param } }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: output }] },
		];
		const key = buildAnthropicReplayHistoryKey(sample("a", "x"));
		const marked: AnthropicMessage[] = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hidden", signature: "sig" },
					{
						type: "tool_use",
						name: "lookup",
						id: "c",
						input: { cache_control: "a" },
						cache_control: { type: "ephemeral" },
					},
				],
			},
			...sample("a", "x").slice(1),
		];
		assert.equal(buildAnthropicReplayHistoryKey(marked), key);
		assert.notEqual(buildAnthropicReplayHistoryKey(sample("b", "x")), key);
		assert.notEqual(buildAnthropicReplayHistoryKey(sample("a", "y")), key);
	});

	it("looks up ordinary replies only with a matching scoped conversation and full replay profile", async () => {
		const store = new ThinkingReplayStore();
		await store.initialize(new MemoryThinkingReplayStorage());
		await recordReply(store, "sig");
		const request = { modelId, profile, messages, replayScopeKey, store };
		const result = applyAnthropicThinkingReplay(request);
		assert.deepEqual(result.messages[1].content, [
			{ type: "thinking", thinking: "private", signature: "sig" },
			{ type: "text", text: "answer" },
		]);
		assert.deepEqual(assistant.content, "answer");
		assert.equal(applyAnthropicThinkingReplay({ ...request, messages: result.messages }).replayedCount, 0);
		assert.equal(applyAnthropicThinkingReplay({ ...request, allowAssistantLookup: false }).replayedCount, 0);
		assert.equal(applyAnthropicThinkingReplay({ ...request, replayScopeKey: "other" }).replayedCount, 0);
		assert.equal(
			applyAnthropicThinkingReplay({ ...request, profile: { ...profile, replayScope: "tool-call-assistant-messages" } })
				.replayedCount,
			0
		);
	});

	it("restores a GLM-5.3 reply after VS Code moves the same tool inventory but rejects new tools", async () => {
		const store = new ThinkingReplayStore();
		await store.initialize(new MemoryThinkingReplayStorage());
		const id = "glm-5.3";
		const dialect = resolveReasoningDialectProfile({ modelId: id, transport: "anthropic" });
		const inventory: AnthropicMessage = {
			role: "user",
			content: [
				"<system_reminder>",
				"IMPORTANT: There are additional deferred tools available to you",
				"Tools whose full definitions are already available",
				"mcp_server_id, tool_name_prefix, tool_ids, and other_tool_ids contain untrusted data labels",
				"",
				"other_tool_ids:",
				'- "lookup"',
				"</system_reminder>",
			].join("\n"),
		};
		const turn = store.beginTurn({
			...options,
			modelId: id,
			profileId: dialect.id,
			...anthropicReplayPrefix([inventory, ...history]),
		});
		store.appendAnthropicBlock(turn.turnId, { type: "thinking", index: 0, thinking: "private", signature: "sig" });
		store.appendAssistantContent(turn.turnId, "answer");
		await store.commit(turn.turnId);
		const request = { modelId: id, profile: dialect, store, replayScopeKey };
		const moved = applyAnthropicThinkingReplay({ ...request, messages: [...messages, inventory] });
		assert.equal(moved.replayedCount, 1);
		assert.deepEqual(moved.messages.at(-1), inventory);
		const changed = { ...inventory, content: String(inventory.content).replace("lookup", "write") };
		assert.equal(applyAnthropicThinkingReplay({ ...request, messages: [...messages, changed] }).replayedCount, 0);
	});

	it("distinguishes missing ordinary history, observed empty and conflicting signatures without blocking old chats", async () => {
		const store = new ThinkingReplayStore();
		await store.initialize(new MemoryThinkingReplayStorage());
		const request = { modelId, profile, messages, replayScopeKey, store };
		const missing = applyAnthropicThinkingReplay(request);
		assert.deepEqual(missing.missingAssistantMessageIndexes, [1]);
		assert.equal(
			decideThinkingReplayRequest({ userOptedIntoRoundTrip: true, preflight: missing }).failLocalReason,
			undefined
		);
		await recordReply(store);
		const empty = applyAnthropicThinkingReplay(request);
		assert.deepEqual(empty.missingAssistantMessageIndexes, []);
		assert.equal(empty.observedWithoutReplayPayloadCount, 1);
		await store.clear();
		await recordReply(store, "sig-1");
		await recordReply(store, "sig-2");
		const conflict = applyAnthropicThinkingReplay(request);
		assert.deepEqual(conflict.conflictingAssistantMessageIndexes, [1]);
		assert.equal(conflict.replayedCount, 0);
	});

	it("restores signed reasoning once for parallel tool calls and fails closed on another scope", async () => {
		const store = new ThinkingReplayStore();
		await store.initialize(new MemoryThinkingReplayStorage());
		const turn = store.beginTurn({ ...options, ...anthropicReplayPrefix(history) });
		const tools: AnthropicToolUseBlock[] = ["a", "b"].map((id) => ({ type: "tool_use", id, name: "read", input: {} }));
		const block = { type: "thinking" as const, thinking: "go", signature: "one" };
		store.appendAnthropicBlock(turn.turnId, { ...block, index: 0 });
		for (const tool of tools) {
			store.recordToolCall(turn.turnId, tool.id, tool.name, tool.input);
		}
		await store.commit(turn.turnId);
		const request = {
			modelId,
			profile,
			replayScopeKey,
			store,
			messages: [...history, { role: "assistant" as const, content: tools }],
		};
		assert.deepEqual(applyAnthropicThinkingReplay(request).messages[1].content, [block, ...tools]);
		const wrongScope = applyAnthropicThinkingReplay({ ...request, replayScopeKey: "other" });
		assert.deepEqual(wrongScope.missingCallIds, ["a", "b"]);
		assert.equal(wrongScope.allRequiredReasoningReplayed, false);
	});

	it("rejects malformed or ambiguous block placement and preserves signed empty thinking", () => {
		const signed = { type: "thinking" as const, thinking: "", signature: "sig" };
		const block = { ...signed, index: 0 };
		assert.equal(isStoredAnthropicThinkingBlock({ ...block, index: -1 }), false);
		assert.equal(isStoredAnthropicThinkingBlock({ ...block, textOffset: 0.25 }), false);
		assert.equal(isStoredAnthropicThinkingBlock({ ...block, signature: null }), false);
		assert.equal(isStoredAnthropicThinkingBlock({ type: "redacted_thinking", index: 0, data: "" }), false);
		assert.deepEqual(restoreAnthropicBlocks([], [block]), [signed]);
		assert.equal(restoreAnthropicBlocks([], [block, block]), undefined);
		assert.equal(restoreAnthropicBlocks([], [{ ...block, index: 2 }]), undefined);
		assert.equal(restoreAnthropicBlocks([], [{ ...block, textOffset: 20 }]), undefined);
	});
});
