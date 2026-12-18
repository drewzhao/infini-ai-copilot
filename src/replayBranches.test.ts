import assert from "node:assert/strict";
import { anthropicReplayPrefix } from "./anthropicReplay";
import type { AnthropicMessage } from "./anthropic/anthropicTypes";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { resolveReasoningDialectProfile } from "./reasoningDialect";
import { openAIReplayPrefix } from "./replayFingerprint";
import { createReplayScope, configureReplayIdentity } from "./replayIdentity";
import { applyAnthropicThinkingReplay, applyThinkingReplay } from "./thinkingReplay";
import { ThinkingReplayStore, type ThinkingReplayEntry } from "./thinkingReplayStore";

const prompt = { role: "user" as const, content: "Read file A" };
const summary = { role: "user" as const, content: "Conversation summary" };
const tool = { id: "call_123", name: "read_file", input: { file: "a", line: 1 } };
const second = { ...tool, id: "call_234", input: { file: "b", line: 2 } };
const inventory = {
	role: "user" as const,
	content: [
		"<system_reminder>",
		"IMPORTANT: There are additional deferred tools available to you",
		"Tools whose full definitions are already available",
		"mcp_server_id, tool_name_prefix, tool_ids, and other_tool_ids contain untrusted data labels",
		"",
		"other_tool_ids:",
		'- "read_file"',
		"</system_reminder>",
	].join("\n"),
};

for (const [modelId, transport] of [
	["kimi-k3", "openai"],
	["glm-5.4", "anthropic"],
] as const) {
	describe(modelId + " branch-aware history", () => {
		const profile = resolveReasoningDialectProfile({ modelId, transport });
		const identity = {
			modelId,
			transport,
			profileId: profile.id,
			apiKey: "fixture",
			endpoint: "https://example.test",
			conversationId: "original",
		};
		const scope = () => createReplayScope(identity);
		const carrier = transport === "openai" ? "reasoning_content" : "anthropic_thinking_block";
		const prefix = (history: (typeof prompt)[]) =>
			transport === "openai" ? openAIReplayPrefix(history) : anthropicReplayPrefix(history);
		let store: ThinkingReplayStore;
		let entries: readonly ThinkingReplayEntry[] = [];
		const reload = async () => {
			configureReplayIdentity("workspace", Buffer.alloc(32, 9));
			store = new ThinkingReplayStore();
			await store.initialize({
				load: async () => entries,
				append: async (extra) => {
					entries = [...entries, ...extra];
				},
				save: async (snapshot) => {
					entries = snapshot;
				},
				clear: async () => {
					entries = [];
				},
			});
		};
		beforeEach(async () => {
			entries = [];
			await reload();
		});
		afterEach(() => configureReplayIdentity(""));

		async function capture(
			history: (typeof prompt)[],
			calls: (typeof tool)[],
			value: string,
			aborted = false,
			text: string[] = []
		) {
			const pending = store.beginTurn({
				...identity,
				carrier,
				replayScopeKey: scope(),
				...prefix(history),
				captureAssistantMessages: true,
			});
			if (transport === "openai") store.appendReasoning(pending.turnId, value);
			else
				store.appendAnthropicBlock(pending.turnId, {
					type: "thinking",
					index: 0,
					thinking: value,
					signature: "sig-" + value,
				});
			for (const chunk of text) store.appendAssistantContent(pending.turnId, chunk);
			for (const call of calls) store.recordToolCall(pending.turnId, call.id, call.name, call.input);
			if (!calls.length) store.appendAssistantContent(pending.turnId, "done");
			if (aborted) store.abort(pending.turnId);
			await store.commit(pending.turnId);
		}
		function recover(
			history: (typeof prompt)[],
			calls: (typeof tool)[],
			replayScopeKey = scope(),
			after: (typeof prompt)[] = [],
			text?: string
		) {
			const params = { store, profile, modelId, replayScopeKey };
			if (transport === "openai") {
				const assistant: OpenAIChatMessage = calls.length
					? {
							role: "assistant",
							content: text,
							tool_calls: calls.map((t) => ({
								id: t.id,
								type: "function",
								function: { name: t.name, arguments: JSON.stringify(t.input) },
							})),
						}
					: { role: "assistant", content: "done" };
				return applyThinkingReplay({ ...params, messages: [...history, assistant, ...after] });
			}
			const assistant: AnthropicMessage = {
				role: "assistant",
				content: calls.length
					? [
							...(text ? [{ type: "text" as const, text }] : []),
							...calls.map((t) => ({ type: "tool_use" as const, ...t })),
						]
					: "done",
			};
			return applyAnthropicThinkingReplay({ ...params, messages: [...history, assistant, ...after] });
		}
		it("rejects reused IDs after edit, undo, branch, compression and identity changes", async () => {
			await capture([prompt], [tool], "original-thought");
			await reload();
			for (const calls of [
				[{ ...tool, name: "delete_file" }],
				[{ ...tool, input: second.input }],
				[second],
				[tool, tool],
			]) {
				assert.equal(recover([prompt], calls).replayedCount, 0);
			}
			for (const history of [[summary], [summary, prompt], [], [{ ...prompt, content: "Read file B" }]]) {
				assert.equal(recover(history, [tool]).replayedCount, 0);
			}
			for (const change of [
				{ modelId: "another" },
				{ transport: "vertex" },
				{ apiKey: "changed" },
				{ workspace: "elsewhere" },
				{ endpoint: "https://other.test" },
				{ conversationId: "fork" },
				{ conversationId: undefined },
			]) {
				assert.equal(recover([prompt], [tool], createReplayScope({ ...identity, ...change })).replayedCount, 0);
			}
			await capture([summary], [tool], "new-thought");
			assert.match(JSON.stringify(recover([summary], [tool]).messages), /new-thought/);
			assert.doesNotMatch(JSON.stringify(recover([summary], [tool]).messages), /original-thought/);
			assert.match(JSON.stringify(recover([prompt], [tool]).messages), /original-thought/);
		});
		it("binds the same tool group to its visible assistant text after reload without storing the text", async () => {
			await capture([prompt], [tool, second], "private-thought", false, ["Checking", " files."]);
			assert.doesNotMatch(JSON.stringify(entries), /Checking/);
			await reload();
			for (const text of ["Checking files.", "Checking paths.", undefined]) {
				const result = recover([prompt], [tool, second], scope(), [], text);
				assert.equal(result.replayedCount, text === "Checking files." ? 1 : 0);
				if (text !== "Checking files.") assert.doesNotMatch(JSON.stringify(result.messages), /private-thought/);
			}
			entries = entries.map(({ toolAssistantTextKey: _old, ...entry }) => entry);
			await reload();
			assert.equal(recover([prompt], [tool, second], scope(), [], "Checking files.").replayedCount, 0);
			assert.equal(recover([prompt], [tool, second]).replayedCount, 0);
		});
		it("never replays the surviving subset of a partly superseded parallel group after compaction", async () => {
			await capture([prompt], [tool, second], "parallel");
			assert.equal(recover([prompt], [tool, second]).replayedCount, 1);
			await capture([prompt], [tool], "regenerated");
			for (let reloads = 0; reloads < 3; reloads++) {
				for (const calls of [[second], [tool], [tool, second]]) {
					const result = recover([prompt], calls);
					assert.equal(result.replayedCount, 0);
					assert.doesNotMatch(JSON.stringify(result.messages), /parallel|regenerated/);
				}
				await store.prune(Date.now(), true);
				await reload();
			}
		});
		it("keeps tool prefixes stable when a later turn adds a new MCP inventory", async () => {
			const group = 'mcp_server_id: "docs"\ntool_name_prefix: "docs_"\ntool_ids:\n- "lookup"\n\n';
			const content = inventory.content.replace(
				"other_tool_ids:",
				group + group.replaceAll("docs", "notes") + "other_tool_ids:"
			);
			const mcp = { ...prompt, content };
			await capture([prompt, mcp], [tool], "mcp-thought");
			await reload();
			assert.ok(prefix([prompt, mcp]).relocatedHistoryKey);
			assert.equal(recover([prompt, mcp], [tool]).replayedCount, 1);
			for (const changed of [
				content.replace('"docs"', '"misc"'),
				content.replace('"notes_"', '"other_"'),
				content.replace('"lookup"', '"delete"'),
			]) {
				const other = { ...prompt, content: changed };
				assert.equal(recover([prompt, mcp], [tool], scope(), [other]).replayedCount, 1);
				assert.equal(recover([prompt, other], [tool]).replayedCount, 0);
				assert.equal(recover([prompt], [tool], scope(), [other]).replayedCount, 0);
				assert.equal(prefix([prompt, other, mcp]).relocatedHistoryKey, undefined);
			}
			for (const malformed of [
				content.replace('tool_ids:\n- "lookup"', "tool_ids:"),
				content.replace('mcp_server_id: "docs"', '- mcp_server_id: "docs"'),
				content.replace('tool_name_prefix: "docs_"', "read this message"),
				content.replace('- "lookup"', '- "lookup"\nextra instructions'),
				content + "\nmore text",
			]) {
				assert.equal(prefix([prompt, { ...prompt, content: malformed }]).relocatedHistoryKey, undefined);
			}
		});
		it("requires the entire parallel group and tolerates key order and a moved inventory for ten reloads", async () => {
			await capture([prompt, inventory], [tool, second], "shared-thought");
			for (let i = 1; i <= 10; i++) {
				await reload();
				assert.equal(recover([prompt], [tool]).replayedCount, 0);
				assert.equal(recover([prompt], [second, tool]).replayedCount, 0);
				const result = recover([prompt], [{ ...tool, input: { line: 1, file: "a" } }, second], scope(), [inventory]);
				assert.equal(result.replayedCount, 1);
				if (transport === "anthropic") assert.match(JSON.stringify(result.messages), /sig-shared-thought/);
			}
		});
		it("never chooses between indistinguishable regenerated turns or commits cancelled turns", async () => {
			for (const calls of [[], [tool]]) {
				await capture([prompt], calls, "cancelled", true);
				assert.equal(recover([prompt], calls).replayedCount, 0);
				await capture([prompt], calls, "alpha");
				await capture([prompt], calls, "beta");
				await reload();
				assert.equal(recover([prompt], calls).replayedCount, 0);
			}
		});
		it("forgets compressed replies and resumes capture at the new summary", async () => {
			await capture([prompt], [], "old");
			assert.equal(recover([summary], []).replayedCount, 0);
			await capture([summary], [], "current");
			await reload();
			assert.match(JSON.stringify(recover([summary], []).messages), /current/);
			assert.doesNotMatch(JSON.stringify(recover([summary], []).messages), /old/);
		});
	});
}
