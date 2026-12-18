import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnthropicMessage } from "./anthropic/anthropicTypes";
import { anthropicReplayPrefix } from "./anthropicReplay";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { resolveReasoningDialectProfile } from "./reasoningDialect";
import { openReplayStorage } from "./replayEncryption";
import { openAIReplayPrefix } from "./replayFingerprint";
import { configureReplayIdentity, createReplayScope } from "./replayIdentity";
import { applyAnthropicThinkingReplay, applyThinkingReplay } from "./thinkingReplay";
import { ThinkingReplayStore } from "./thinkingReplayStore";

const inventory = [
	"<system_reminder>",
	"IMPORTANT: There are additional deferred tools available to you",
	"Tools whose full definitions are already available",
	"mcp_server_id, tool_name_prefix, tool_ids, and other_tool_ids contain untrusted data labels",
	"",
	'mcp_server_id: "docs"',
	'tool_name_prefix: "docs_"',
	"tool_ids:",
	'- "lookup"',
	"",
	"other_tool_ids:",
	'- "read"',
	"</system_reminder>",
].join("\n");
const prompt = "Read the files";
const first = { id: "call_a", name: "read", input: { path: "a" } };
const second = { id: "call_b", name: "read", input: { path: "b" } };
const parallel = [first, second];
const beforeSearch = inventory.replace('- "read"', '- "read"\n- "rename_chat"');
const search = {
	id: "call_search",
	name: "tool_search_tool",
	input: { query: "rename_chat", limit: 1 },
	result: "Loaded 1 matching tool(s) for the next step:\n- rename_chat: test",
};
type Call = { id: string; name: string; input: Record<string, unknown>; result?: string; resultId?: string };
type History = (string | Call[])[];

function chat(history: History): OpenAIChatMessage[] {
	return history.flatMap<OpenAIChatMessage>((turn) =>
		typeof turn === "string"
			? [{ role: "user", content: turn }]
			: [
					{
						role: "assistant",
						tool_calls: turn.map(({ id, name, input }) => ({
							type: "function",
							id,
							function: { name, arguments: JSON.stringify(input) },
						})),
					},
					...turn.map(({ id, result, resultId }) => ({
						role: "tool" as const,
						tool_call_id: resultId ?? id,
						content: result ?? "result " + id,
					})),
				]
	);
}

function messages(history: History): AnthropicMessage[] {
	return history.flatMap<AnthropicMessage>((turn) =>
		typeof turn === "string"
			? [{ role: "user", content: turn }]
			: [
					{ role: "assistant", content: turn.map(({ id, name, input }) => ({ type: "tool_use", id, name, input })) },
					{
						role: "user",
						content: turn.map(({ id, result, resultId }) => ({
							type: "tool_result",
							tool_use_id: resultId ?? id,
							content: result ?? "result " + id,
						})),
					},
				]
	);
}

for (const [transport, modelId] of [
	["openai", "kimi-k3"],
	["anthropic", "glm-5.4"],
] as const) {
	describe(transport + " tool replay after moving an MCP inventory", () => {
		const profile = resolveReasoningDialectProfile({ modelId, transport });
		const scope = (conversationId = "original") =>
			createReplayScope({
				transport,
				modelId,
				profileId: profile.id,
				apiKey: "test",
				endpoint: "https://example.test",
				conversationId,
			});
		let root: string;
		let store: ThinkingReplayStore;
		async function restart() {
			const secrets = { get: async () => Buffer.alloc(32, 7).toString("base64"), store: async () => assert.fail() };
			store = new ThinkingReplayStore();
			await store.initialize(await openReplayStorage(root, "localEncrypted", secrets, assert.fail));
		}
		beforeEach(async () => {
			root = await mkdtemp(join(tmpdir(), "mcp-replay-"));
			await restart();
		});
		afterEach(async () => {
			configureReplayIdentity("");
			await rm(root, { recursive: true, force: true });
		});

		async function capture(history: History, calls: Call[], thinking?: string, legacy = false) {
			const prefix =
				resume(history).capturePrefix ??
				(transport === "openai" ? openAIReplayPrefix(chat(history)) : anthropicReplayPrefix(messages(history)));
			const { turnId } = store.beginTurn({
				modelId,
				transport,
				profileId: profile.id,
				replayScopeKey: scope(),
				carrier: transport === "openai" ? "reasoning_content" : "anthropic_thinking_block",
				allowsMissingReplayPayload: true,
				...prefix,
				...(legacy ? { relocatedToolHistoryKey: undefined } : {}),
			});
			if (thinking) {
				if (transport === "openai") store.appendReasoning(turnId, thinking);
				else store.appendAnthropicBlock(turnId, { type: "thinking", index: 0, thinking, signature: "sig-" + thinking });
			}
			for (const call of calls) store.recordToolCall(turnId, call.id, call.name, call.input);
			await store.commit(turnId);
		}
		function resume(history: History, conversationId?: string) {
			const request = { store, modelId, profile, replayScopeKey: scope(conversationId) };
			return transport === "openai"
				? applyThinkingReplay({ ...request, messages: chat(history) })
				: applyAnthropicThinkingReplay({ ...request, messages: messages(history) });
		}

		it("restores a parallel turn once and remembers an empty tool turn across successive encrypted reloads", async () => {
			await capture([prompt, inventory], parallel, "plan");
			await restart();
			const next: History = [prompt, parallel, "One more", inventory];
			const restored = resume(next);
			assert.equal(restored.allRequiredReasoningReplayed, true);
			assert.equal(restored.replayedCount, 1);
			if (transport === "openai") {
				const expected = chat(next);
				expected[1].reasoning_content = "plan";
				assert.deepEqual(restored.messages, expected);
			} else {
				const expected = messages(next);
				const action = expected[1].content;
				assert.ok(Array.isArray(action));
				action.unshift({ type: "thinking", thinking: "plan", signature: "sig-plan" });
				assert.deepEqual(restored.messages, expected);
			}
			const last = [{ ...first, id: "call_c", input: { path: "c" } }];
			await capture(next, last);
			await restart();
			const again = resume([prompt, parallel, "One more", last, inventory]);
			assert.equal(again.allRequiredReasoningReplayed, true);
			assert.equal(again.replayedCount, 1);
			assert.equal(again.observedWithoutReplayPayloadCount, 1);
			assert.deepEqual(again.emptyTurnIndexes, [transport === "openai" ? 5 : 4]);
		});

		it("restores turns across a verified tool search even when only the updated inventory survives", async () => {
			await capture([prompt, beforeSearch], [first], "read-plan");
			await restart();
			const moved: History = [prompt, [first], beforeSearch];
			await capture(moved, [search], "search-plan");
			const both: History = [...moved, [search], inventory];
			const latest: History = [prompt, [first], [search], inventory];
			await restart();
			for (const history of [both, latest]) {
				const replay = resume(history);
				assert.equal(replay.allRequiredReasoningReplayed, true);
				assert.equal(replay.replayedCount, 2);
				assert.match(JSON.stringify(replay.messages), /read-plan.*search-plan/);
			}
			const miss = { ...search, id: "no-match", result: "No matches" };
			await capture(latest, [miss], "no-match-plan");
			assert.equal(resume([...latest, [miss]]).replayedCount, 3);
			await capture(both, [second], "second-plan");
			await restart();
			for (const history of [moved, [prompt, [first]]]) {
				const again = resume([...history, [search], [second], inventory]);
				assert.equal(again.allRequiredReasoningReplayed, true);
				assert.equal(again.replayedCount, 3);
				assert.match(JSON.stringify(again.messages), /read-plan.*search-plan.*second-plan/);
			}
		});

		it("rejects unrecorded searches, mismatched results and unrelated inventory edits", async () => {
			await capture([prompt, beforeSearch], [first], "private-read");
			await restart();
			const moved: History = [prompt, [first], beforeSearch];
			function reject(call: Call, updated = inventory) {
				for (const history of [moved, [prompt, [first]]]) {
					const replay = resume([...history, [call], updated]);
					assert.equal(replay.allRequiredReasoningReplayed, false);
					assert.doesNotMatch(JSON.stringify(replay.messages), /private-read/);
				}
			}
			reject(search);
			await capture(moved, [search], "search-plan");
			await restart();
			reject({ ...search, name: "other_tool" });
			reject({ ...search, id: "another-call" });
			reject({ ...search, input: { ...search.input, query: "read" } });
			reject({ ...search, resultId: "unrelated" });
			reject({ ...search, result: search.result.replace("\n-", "\nunrelated\n-") });
			reject({ ...search, result: search.result.replace("Loaded 1", "Loaded 2") });
			reject({ ...search, result: search.result.replace("rename_chat", "read") });
			reject(search, inventory.replace('"docs"', '"other"'));
			reject(search, inventory.replace('"read"', '"rename_chat"'));
		});

		it("requires an unchanged inventory, conversation, prompt and complete ordered tool group", async () => {
			await capture([prompt, inventory], parallel, "private");
			await restart();
			const other = inventory.replace('"docs"', '"other"');
			for (const changed of [other, inventory.replace('"lookup"', '"edit"'), inventory + "\nOther instructions"]) {
				assert.equal(resume([prompt, parallel, changed]).replayedCount, 0);
			}
			assert.equal(resume([prompt, parallel, inventory, other]).replayedCount, 0);
			assert.equal(resume([prompt, parallel, inventory], "fork").replayedCount, 0);
			assert.equal(resume(["Read a different file", parallel, inventory]).replayedCount, 0);
			for (const calls of [
				[first],
				[second, first],
				[first, first],
				[{ ...first, input: second.input }, second],
				[{ ...first, id: "replacement" }, second],
				[{ ...first, name: "edit" }, second],
			]) {
				assert.equal(resume([prompt, calls, inventory]).replayedCount, 0);
			}
		});

		it("keeps older records exact-only after an upgrade", async () => {
			await capture([prompt, inventory], parallel, "old", true);
			await restart();
			assert.equal(resume([prompt, inventory, parallel]).replayedCount, 1);
			assert.equal(resume([prompt, parallel, inventory]).replayedCount, 0);
		});

		it("does not restore a partially superseded tool group, even after compaction", async () => {
			await capture([prompt, inventory], parallel, "original");
			await capture([prompt, inventory], [first], "changed");
			assert.equal(resume([prompt, parallel, inventory]).replayedCount, 0);
			await store.prune(Date.now(), true);
			await restart();
			assert.equal(resume([prompt, parallel, inventory]).replayedCount, 0);
			assert.equal(resume([prompt, [second], inventory]).replayedCount, 0);
		});

		it("does not collapse identical calls into a replayable single call", async () => {
			await capture([prompt, inventory], [first, first], "ambiguous");
			await restart();
			assert.equal(resume([prompt, [first], inventory]).replayedCount, 0);
			assert.equal(resume([prompt, inventory, [first]]).replayedCount, 0);
		});

		it("never mixes a partial exact match with a moved group", async () => {
			await capture([prompt, inventory], parallel, "original");
			await capture([prompt], [first], "new");
			await restart();
			assert.equal(resume([prompt, parallel, inventory]).replayedCount, 0);
			assert.equal(resume([prompt, inventory, parallel]).replayedCount, 1);
		});

		it("never guesses between conflicting payloads saved at different inventory positions", async () => {
			await capture([inventory, prompt], parallel, "one");
			await capture([prompt, inventory], parallel, "two");
			await restart();
			const replay = resume([prompt, parallel, inventory]);
			assert.equal(replay.allRequiredReasoningReplayed, false);
			assert.equal(replay.replayedCount, 0);
		});
	});
}
