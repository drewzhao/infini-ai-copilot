import assert from "assert/strict";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { anthropicReplayPrefix } from "./anthropicReplay";
import { resolveReasoningDialectProfile } from "./reasoningDialect";
import { openReplayStorage } from "./replayEncryption";
import { openAIReplayPrefix } from "./replayFingerprint";
import { configureReplayIdentity, createReplayScope, getConversationId } from "./replayIdentity";
import { applyAnthropicThinkingReplay, applyThinkingReplay } from "./thinkingReplay";
import { ThinkingReplayStore } from "./thinkingReplayStore";

const inventory = {
	role: "user" as const,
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
const prompt = { role: "user" as const, content: "same prompt" };
const reply = { role: "assistant" as const, content: "same visible reply" };

describe("Scoped reasoning replay across encrypted reloads", () => {
	it("does not resurrect a superseded parallel call ID after compaction with tied timestamps", async () => {
		const root = await mkdtemp(join(tmpdir(), "replay-conflict-"));
		try {
			const secrets = { get: async () => Buffer.alloc(32, 2).toString("base64"), store: async () => assert.fail() };
			const reopen = async () => {
				const store = new ThinkingReplayStore({ now: () => 1000 });
				await store.initialize(await openReplayStorage(root, "localEncrypted", secrets, assert.fail));
				return store;
			};
			const store = await reopen();
			const target = {
				modelId: "example",
				profileId: "test",
				transport: "openai" as const,
				carrier: "reasoning_content" as const,
			};
			const replayScopeKey = createReplayScope({
				...target,
				apiKey: "test-key",
				endpoint: "https://example.test",
				conversationId: "one",
			});
			const base = { ...target, replayScopeKey };
			for (const [ids, text] of [
				[["A", "B"], "first"],
				[["A"], "second"],
			] as const) {
				const turn = store.beginTurn(base);
				for (const id of ids) store.recordToolCall(turn.turnId, id);
				store.appendReasoning(turn.turnId, text);
				await store.commit(turn.turnId);
			}
			await reopen(); // Rebuild the compacted snapshot with both live entries.
			const resumed = await reopen();
			const replaced = resumed.lookup({ ...base, callId: "A" });
			assert.equal(replaced?.conflictingReplayPayload, true);
			assert.equal(replaced?.reasoningContent, undefined);
			assert.equal(resumed.lookup({ ...base, callId: "B" })?.reasoningContent, "first");
		} finally {
			configureReplayIdentity("");
			await rm(root, { recursive: true, force: true });
		}
	});

	for (const [transport, modelId] of [
		["openai", "kimi-k3.1-pro"],
		["anthropic", "glm-5.4"],
	] as const) {
		it(`${modelId} keeps identical ordinary replies isolated even when Copilot moves the tool inventory`, async () => {
			const root = await mkdtemp(join(tmpdir(), "replay-isolation-"));
			try {
				const profile = resolveReasoningDialectProfile({ modelId, transport });
				const secrets = { get: async () => Buffer.alloc(32, 7).toString("base64"), store: async () => assert.fail() };
				const open = async () => {
					const store = new ThinkingReplayStore();
					await store.initialize(await openReplayStorage(root, "localEncrypted", secrets, assert.fail));
					return store;
				};
				const scratch = await open();
				const identity = {
					modelId,
					transport,
					profileId: profile.id,
					endpoint: "https://example.test/api",
					apiKey: "key-A",
				};
				const original = [inventory, prompt];
				for (const id of ["first", "second"]) {
					const turn = scratch.beginTurn({
						modelId,
						transport,
						profileId: profile.id,
						replayScopeKey: createReplayScope({ ...identity, conversationId: id }),
						captureAssistantMessages: true,
						carrier: transport === "openai" ? "reasoning_content" : "anthropic_thinking_block",
						...(transport === "openai" ? openAIReplayPrefix(original) : anthropicReplayPrefix(original)),
					});
					if (transport === "openai") scratch.appendReasoning(turn.turnId, "secret-" + id);
					else
						scratch.appendAnthropicBlock(turn.turnId, {
							type: "thinking",
							index: 0,
							thinking: "secret-" + id,
							signature: "sig-" + id,
						});
					scratch.appendAssistantContent(turn.turnId, reply.content);
					await scratch.commit(turn.turnId);
				}
				const store = await open();
				for (const messages of [
					[...original, reply],
					[prompt, reply, inventory],
				]) {
					const replay = (hint: unknown, overrides: Partial<typeof identity> = {}) => {
						const conversationId = getConversationId({ modelOptions: { _conversationId: hint } });
						const replayScopeKey = createReplayScope({ ...identity, ...overrides, conversationId });
						const input = { store, profile, modelId, messages, replayScopeKey, allowAssistantLookup: !!conversationId };
						return transport === "openai" ? applyThinkingReplay(input) : applyAnthropicThinkingReplay(input);
					};
					for (const id of ["first", "second"]) {
						const result = replay(id);
						assert.equal(result.replayedCount, 1);
						const text = JSON.stringify(result.messages);
						assert.ok(text.includes("secret-" + id));
						assert.ok(!text.includes(id === "first" ? "secret-second" : "secret-first"));
						if (transport === "anthropic") assert.ok(text.includes("sig-" + id));
					}
					for (const id of [undefined, {}, "", "new"]) assert.deepEqual(replay(id).messages, messages);
					assert.deepEqual(replay("first", { apiKey: "key-B" }).messages, messages);
					assert.deepEqual(replay("first", { endpoint: "https://other.test/api" }).messages, messages);
				}
			} finally {
				configureReplayIdentity("");
				await rm(root, { recursive: true, force: true });
			}
		});
	}
});
