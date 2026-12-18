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
type History = (string | (typeof first)[])[];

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
					...turn.map(({ id }) => ({
						role: "tool" as const,
						tool_call_id: id,
						content: "result " + id,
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
						content: turn.map(({ id }) => ({
							type: "tool_result",
							tool_use_id: id,
							content: "result " + id,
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

		async function capture(history: History, calls: (typeof first)[], thinking?: string, legacy = false) {
			const prefix =
				transport === "openai" ? openAIReplayPrefix(chat(history)) : anthropicReplayPrefix(messages(history));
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
