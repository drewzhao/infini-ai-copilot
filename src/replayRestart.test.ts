import assert from "assert/strict";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { resolveReasoningDialectProfile } from "./reasoningDialect";
import { openAIReplayPrefix } from "./replayFingerprint";
import { createReplayScope } from "./replayIdentity";
import { applyThinkingReplay } from "./thinkingReplay";
import { ThinkingReplayStore, type ThinkingReplayEntry, type ThinkingReplayStorage } from "./thinkingReplayStore";

function inventory(...names: string[]): OpenAIChatMessage {
	return {
		role: "user",
		content: [
			"<system_reminder>",
			"IMPORTANT: There are additional deferred tools available to you",
			"Tools whose full definitions are already available",
			"mcp_server_id, tool_name_prefix, tool_ids, and other_tool_ids contain untrusted data labels",
			"",
			"other_tool_ids:",
			...names.map((n) => '- "' + n + '"'),
			"</system_reminder>",
		].join("\n"),
	};
}

const modelId = "kimi-k3";
const profile = resolveReasoningDialectProfile({ modelId, transport: "openai" });
const scope = {
	modelId,
	profileId: profile.id,
	replayScopeKey: "test:stable",
	transport: "openai" as const,
	carrier: "reasoning_content" as const,
};
const user: OpenAIChatMessage = { role: "user", content: "read  a" };
const callId = "call_496383db19e043f0";
function call(id = callId, name = "read", args = '{"line":1,"file":"a"}'): OpenAIChatMessage {
	return { role: "assistant", tool_calls: [{ id, type: "function", function: { name, arguments: args } }] };
}
const result: OpenAIChatMessage = { role: "tool", tool_call_id: callId, content: "ok" };
const reply: OpenAIChatMessage = { role: "assistant", content: "done" };
const latest = inventory("read", "next");
async function saveReply(store: ThinkingReplayStore, history: OpenAIChatMessage[], text: string) {
	const turn = store.beginTurn({ ...scope, ...openAIReplayPrefix(history), captureAssistantMessages: true });
	store.appendReasoningText(turn.turnId, text);
	store.appendAssistantContent(turn.turnId, "done");
	await store.commit(turn.turnId);
}
describe("Copilot restart replay", () => {
	it("keeps five identical replies distinct through three reloads when earlier tool inventories disappear", async () => {
		let snapshot: readonly ThinkingReplayEntry[] = [];
		const storage: ThinkingReplayStorage = {
			load: async () => snapshot,
			save: async (entries) => {
				snapshot = entries;
			},
			append: async (entries) => {
				snapshot = [...snapshot, ...entries];
			},
			clear: async () => {
				snapshot = [];
			},
		};
		const original = [user, inventory("read", "next", "notebook"), call(), result, latest];
		const live = new ThinkingReplayStore();
		await live.initialize(storage);
		const tool = live.beginTurn(scope);
		live.appendReasoningText(tool.turnId, "tool");
		live.recordToolCall(tool.turnId, callId);
		await live.commit(tool.turnId);
		for (let i = 1; i <= 5; i++) {
			await saveReply(live, original, "reply-" + i);
			original.push(reply, user);
		}
		const expected = ["tool", "reply-1", "reply-2", "reply-3", "reply-4", "reply-5"];
		for (let n = 0; n < 3; n++) {
			const store = new ThinkingReplayStore();
			await store.initialize(storage);
			const messages = [user, call(), result, ...original.slice(5), latest];
			const replay = applyThinkingReplay({ ...scope, profile, store, messages });
			assert.deepEqual(
				replay.messages.filter((m) => m.role === "assistant").map((m) => m.reasoning_content),
				expected
			);
			assert.deepEqual(replay.messages.at(-1), latest);
			assert.equal(reply.reasoning_content, undefined);
		}
	});

	it("retains replies from before a tool search when only the refreshed list survives a restart", async () => {
		const previous = inventory("read", "next", "notebook");
		const before = [user, previous];
		const history = [...before, reply, user, call(), result, latest];
		const store = new ThinkingReplayStore();
		const records: ThinkingReplayEntry[] = [];
		const storage: ThinkingReplayStorage = {
			load: async () => records,
			save: async () => {},
			clear: async () => {},
			append: async (entries) => {
				records.push(...entries);
			},
		};
		await store.initialize(storage);
		await saveReply(store, before, "early");
		const after = [user, reply, user, call(), result, reply, user, latest];
		// The changed inventory alone is not evidence of continuity.
		assert.equal(applyThinkingReplay({ ...scope, store, profile, messages: after }).replayedCount, 0);
		assert.equal(applyThinkingReplay({ ...scope, store, profile, messages: history }).replayedCount, 1);
		await saveReply(store, history, "later");
		const reloaded = new ThinkingReplayStore();
		await reloaded.initialize(storage);
		const replay = applyThinkingReplay({ ...scope, store: reloaded, profile, messages: after });
		assert.equal(replay.messages[1].reasoning_content, "early");
		assert.equal(replay.messages[5].reasoning_content, "later");
	});

	it("does not relax user input, tool arguments, results, other instructions or the latest inventory", async () => {
		const store = new ThinkingReplayStore();
		await saveReply(store, [user, latest, call(), result], "secret");
		for (const history of [
			[{ ...user, content: "read a" }, call(), result],
			[user, call(callId, "other"), result],
			[user, call(callId, "read", '{"line":2,"file":"a"}'), result],
			[user, call(), { ...result, content: "new" }],
			[user, call(), result, { role: "user" as const, content: "<system_reminder>changed</system_reminder>" }],
		]) {
			const applied = applyThinkingReplay({ ...scope, store, profile, messages: [...history, reply, latest] });
			assert.ok(!JSON.stringify(applied.messages).includes("secret"));
		}
		const changed = [user, call(), result, reply, inventory("read", "write")];
		assert.equal(applyThinkingReplay({ ...scope, store, profile, messages: changed }).replayedCount, 0);
	});

	it("skips an ambiguous relocated match with two different reasoning payloads", async () => {
		const store = new ThinkingReplayStore();
		await saveReply(store, [user, latest, call(), result], "A");
		await saveReply(store, [latest, user, call(), result], "B");
		const replay = applyThinkingReplay({ ...scope, profile, store, messages: [user, call(), result, reply, latest] });
		assert.deepEqual(replay.conflictingAssistantMessageIndexes, [3]);
		assert.equal(replay.replayedCount, 0);
	});

	it("requires the exact prompt, tool id, name and inputs without a session hint", async () => {
		const replayScopeKey = createReplayScope({ ...scope, apiKey: "test", endpoint: "https://test.invalid" });
		const store = new ThinkingReplayStore();
		for (const id of [callId, "call_1"]) {
			const turn = store.beginTurn({ ...scope, replayScopeKey, ...openAIReplayPrefix([user]) });
			store.appendReasoningText(turn.turnId, "tool");
			store.recordToolCall(turn.turnId, id, "read", { file: "a", line: 1 });
			await store.commit(turn.turnId);
		}
		const recover = (messages: OpenAIChatMessage[]) =>
			applyThinkingReplay({ store, profile, modelId, messages, replayScopeKey, allowAssistantLookup: false })
				.replayedCount;
		assert.equal(recover([user, call()]), 1);
		assert.equal(recover([user, call("call_1")]), 0);
		assert.equal(recover([user, call(callId, "other")]), 0);
		assert.equal(recover([user, call(callId, "read", "{}")]), 0);
		assert.equal(recover([{ ...user, content: "other" }, call()]), 0);
	});
});
