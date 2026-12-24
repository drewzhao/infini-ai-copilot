import assert from "node:assert/strict";
import type {
	AnthropicMessage,
	AnthropicRequestBody,
	AnthropicThinkingBlock,
	AnthropicToolUseBlock,
} from "./anthropic/anthropicTypes";
import { anthropicReplayPrefix } from "./anthropicReplay";
import { prepareMessagesBinding } from "./copilotCompaction";
import { resolveModelPolicy } from "./modelPolicy";
import { applyAnthropicThinkingReplay } from "./thinkingReplay";
import { isReplayEntry, ThinkingReplayStore, type ThinkingReplayEntry } from "./thinkingReplayStore";

type SignedContext = Pick<AnthropicRequestBody, "tools" | "system" | "tool_choice">;
const user = (text: string): AnthropicMessage => ({ role: "user", content: [{ type: "text", text }] });
const reminder = user("<system_reminder>\nprivate-reminder\n</system_reminder>");
const source = [reminder, user("<current_datetime>2026-12-24T08:00:00Z</current_datetime>\n\nread record")];
const instruction = user(
	"Please create a detailed summary of the conversation so far. The history is being compacted so moving forward, respond only with the summary text."
);
const summary = "private-summary\nsecond line";
const frame = (text = summary) =>
	user(
		"Some of the conversation history has been summarized to free up context.\n\n" +
			"You were originally given instructions from a user over one or more turns. Here were the user messages:\n" +
			"<user_message>\nread record\n</user_message>\n\nHere is a summary of the prior context:\n<summary>\n" +
			text +
			"\n</summary>\n"
	);
const call: AnthropicToolUseBlock = { type: "tool_use", id: "c", name: "read", input: { file: "a" } };
const tool: AnthropicMessage = { role: "assistant", content: [call] };
const result = (content: string): AnthropicMessage => ({
	role: "user",
	content: [{ type: "tool_result", tool_use_id: call.id, content }],
});
const output = result("private-result");
const visible = { type: "text" as const, text: "private-answer" };
const answer: AnthropicMessage = { role: "assistant", content: [visible] };
const next = user("continue");
const replayScopeKey = "v3:" + "a".repeat(64);

for (const modelId of ["claude-sonnet-5-5", "glm-5.4"]) {
	describe("Messages compaction for " + modelId, () => {
		const model = { id: modelId, object: "model", owned_by: "infini", created: 1 };
		const { profile } = resolveModelPolicy(
			model,
			model,
			{
				transport: "anthropic",
				endpointKind: "messages",
				baseUrl: "https://cloud.infini-ai.com/maas",
				source: "catalog",
			},
			{ tools: {}, images: {}, disabled: [], enabledReplay: [], explicitDisable: false }
		);
		const signedContext: SignedContext | undefined =
			modelId === "claude-sonnet-5-5"
				? {
						system: "private-system",
						tools: [{ name: "read", description: "read a file" }],
						tool_choice: { type: "auto" },
					}
				: undefined;
		const thought = (label: string): AnthropicThinkingBlock =>
			signedContext ? { type: "thinking", thinking: "", signature: label } : { type: "thinking", thinking: label };
		let store: ThinkingReplayStore;
		let entries: readonly ThinkingReplayEntry[];
		async function reload() {
			store = new ThinkingReplayStore();
			await store.initialize({
				load: async () => JSON.parse(JSON.stringify(entries)),
				append: async (batch) => {
					entries = [...entries, ...batch];
				},
				save: async (batch) => {
					entries = batch;
				},
				clear: async () => {
					entries = [];
				},
			});
		}
		beforeEach(async () => {
			entries = [];
			await reload();
		});
		function replay(messages: AnthropicMessage[], context = signedContext) {
			return applyAnthropicThinkingReplay({
				modelId,
				profile,
				messages,
				signedContext: context,
				store,
				replayScopeKey,
			});
		}
		function begin(original: AnthropicMessage[], response: string | AnthropicToolUseBlock, label: string) {
			const preflight = replay(original);
			const { turnId } = store.beginTurn({
				modelId,
				profileId: profile.id,
				transport: "anthropic",
				replayScopeKey,
				...(preflight.capturePrefix ?? anthropicReplayPrefix(original)),
				continuation: preflight.continuation,
				bindCompaction: prepareMessagesBinding(preflight.messages, signedContext),
				captureAssistantMessages: true,
				carrier: "anthropic_thinking_block",
			});
			store.appendAnthropicBlock(turnId, { ...thought(label), index: 0 });
			if (typeof response === "string") store.appendAssistantContent(turnId, response);
			else store.recordToolCall(turnId, response.id, response.name, response.input);
			return turnId;
		}
		const summarize = () => begin([...source, instruction], summary, "summary-only");

		it("restores only the retained ordinary reply after the concurrent summary commits", async () => {
			const history = [frame(), reminder, answer, next];
			const reply = begin(source, visible.text, "reply");
			const compact = summarize();
			await store.commit(reply);
			assert.equal(replay(history).replayedCount, 0);
			await store.commit(compact);
			assert.ok(entries.every(isReplayEntry));
			assert.doesNotMatch(JSON.stringify(entries), /private-/);
			await reload();
			const restored = replay(history);
			assert.equal(restored.replayedCount, 1);
			assert.deepEqual(restored.messages[2].content, [thought("reply"), visible]);
			assert.deepEqual(answer.content, [visible]);
			assert.equal(replay(history.with(0, frame("edited"))).replayedCount, 0);
			assert.equal(replay(history.with(2, { role: "assistant", content: "edited" })).replayedCount, 0);
		});

		it("follows a retained tool call and exact result to the ordinary reply across reload", async () => {
			const turn = begin(source, call, "tool");
			await store.commit(summarize());
			await store.commit(turn);
			await store.commit(begin([...source, tool, output], visible.text, "reply"));
			await reload();
			const history = [frame(), reminder, tool, output, answer, next];
			const restored = replay(history);
			assert.equal(restored.replayedCount, 2);
			assert.deepEqual(restored.messages[2].content, [thought("tool"), call]);
			assert.deepEqual(restored.messages[4].content, [thought("reply"), visible]);
			assert.equal(restored.allRequiredReasoningReplayed, true);
			const changed = replay(history.with(3, result("edited")));
			assert.equal(changed.replayedCount, 1);
			assert.deepEqual(changed.messages[4], answer);
			assert.equal(replay(history.toSpliced(4, 0, user("branch"))).replayedCount, 1);
			const edited = { ...call, input: { file: "b" } };
			assert.equal(replay(history.with(2, { role: "assistant", content: [edited] })).replayedCount, 0);
			if (signedContext) {
				assert.equal(
					replay(history, { ...signedContext, tools: [{ name: "read", description: "edited" }] }).replayedCount,
					0
				);
				assert.equal(replay(history, { ...signedContext, system: "edited" }).replayedCount, 0);
			}
		});
	});
}
