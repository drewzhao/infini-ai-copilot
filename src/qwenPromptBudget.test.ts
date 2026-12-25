import assert from "assert/strict";
import { QwenPromptBudget } from "./qwenPromptBudget";
import { applyChatCompletionsOutputBudget } from "./modelConfiguration";

describe("Qwen4 measured near-limit continuations", () => {
	const first = { role: "user", content: "ordinary text" };
	const prefix = { messages: [first], tools: [{ name: "read_file" }], enable_thinking: true };
	const tail = [
		{ role: "assistant", content: "", reasoning_content: "推理", tool_calls: [{ id: "1" }] },
		{ role: "tool", content: "新文件" },
	];
	const next = { ...prefix, messages: [first, ...tail] };
	const inputLimit = 983616;
	it("counts only the appended messages including reasoning and tool results and keeps a smaller user setting", () => {
		const tracker = new QwenPromptBudget();
		tracker.remember("chat", { ...prefix, max_tokens: 32768 }, inputLimit, 980000);
		const ceiling = tracker.remaining("chat", next, inputLimit);
		assert.equal(ceiling, 20000 - Buffer.byteLength(JSON.stringify(tail)));
		assert.equal(tracker.remaining("chat", { ...prefix, max_completion_tokens: 512 }, inputLimit), 20000);
		for (const cap of [1024, 32768, 262144]) {
			const body = { ...next, max_tokens: cap };
			applyChatCompletionsOutputBudget(
				body,
				{ modelOptions: { max_tokens: 32768, _enableThinking: true } },
				32768,
				32768,
				{ context: 1000000, maximum: 262144 },
				ceiling
			);
			assert.equal(body.max_tokens, Math.min(cap, ceiling));
		}
	});
	it("never reuses an unrelated session, edited history, compacted prompt, different mode, tools or image", () => {
		const tracker = new QwenPromptBudget();
		tracker.remember("chat", prefix, inputLimit, 982000);
		assert.equal(tracker.remaining("other", next, inputLimit), undefined);
		for (const changed of [
			{ ...next, tools: [] },
			{ ...next, enable_thinking: false },
			{ ...next, messages: [{ role: "user", content: "summary" }, ...tail] },
			{ ...next, messages: [first, { role: "user", content: [{ type: "image_url" }] }] },
			{ ...next, messages: [] },
		])
			assert.equal(tracker.remaining("chat", changed, inputLimit), undefined);
		tracker.clear();
		assert.equal(tracker.remaining("chat", next, inputLimit), undefined);
	});
	it("does not shrink on a byte estimate alone, bogus usage or stale measurements", () => {
		const tracker = new QwenPromptBudget();
		const large = { ...prefix, messages: [first, { role: "user", content: "中".repeat(340000) }] };
		for (const count of [934435, NaN, 0, 983617]) {
			tracker.remember("chat", prefix, inputLimit, count);
			assert.equal(tracker.remaining("chat", large, inputLimit), undefined);
		}
		tracker.remember("chat", prefix, inputLimit, 934436);
		assert.equal(tracker.remaining("chat", large, inputLimit), 16384);
		tracker.remember("chat", prefix, inputLimit, 2500);
		assert.equal(tracker.remaining("chat", large, inputLimit), undefined);
		for (let i = 0; i < 33; i++) tracker.remember(String(i), prefix, inputLimit, 981000);
		assert.equal(tracker.remaining("0", next, inputLimit), undefined);
		assert.equal(tracker.remaining("32", large, inputLimit), 16384);
	});
});
