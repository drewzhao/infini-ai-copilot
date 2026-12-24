import assert from "node:assert/strict";
import { copilotUsage } from "./copilotUsage";
import { RequestRun } from "./requestDiagnostics";
import { chatUsage, messagesUsage } from "./usageMetrics";

describe("Copilot BYOK token usage", () => {
	const completed = new RequestRun("lab").finish();
	const counts = { inputTokens: 39217, outputTokens: 83, cachedTokens: 9456, reasoningTokens: 32 };

	it("passes inclusive totals and optional breakdowns once without exposing diagnostics", () => {
		const usage = { ...counts, ttftMs: 3, cacheWriteTokens: 120, internal: "private" };
		assert.deepEqual(copilotUsage(usage, completed), {
			prompt_tokens: 39217,
			completion_tokens: 83,
			prompt_tokens_details: { cached_tokens: 9456 },
			completion_tokens_details: { reasoning_tokens: 32 },
		});
	});

	it("uses the complete Messages prompt including read and write tokens", () => {
		const usage = messagesUsage({
			input_tokens: 100,
			cache_read_input_tokens: 200,
			cache_creation_input_tokens: 50,
			output_tokens: 20,
		});
		assert.deepEqual(copilotUsage(usage, completed), {
			prompt_tokens: 350,
			completion_tokens: 20,
			prompt_tokens_details: { cached_tokens: 200 },
		});
	});

	it("forwards only reported Messages thinking counts and never adds them to total output", () => {
		for (const n of [0, 7, 19, -1, 20, 1.5, Number.NaN, undefined]) {
			const usage = messagesUsage({
				input_tokens: 42,
				output_tokens: 19,
				output_tokens_details: { thinking_tokens: n },
			});
			const counts = copilotUsage(usage, completed);
			assert.equal(counts?.completion_tokens, 19);
			assert.equal(counts?.completion_tokens_details?.reasoning_tokens, n === 0 || n === 7 || n === 19 ? n : undefined);
		}
	});

	it("leaves the estimate intact for failed, incomplete and cancelled turns and absent counters", () => {
		for (const outcome of ["failed", "cancelled", "incomplete"] as const)
			assert.equal(copilotUsage(counts, { outcome, attempts: [] }), undefined);
		for (const usage of [
			undefined,
			chatUsage({ prompt_tokens: 21 }),
			{ ...counts, inputTokens: 0 },
			{ ...counts, outputTokens: NaN },
		])
			assert.equal(copilotUsage(usage, completed), undefined);
	});

	it("does not replace prompt size with the sum of separately billed continuation requests", () => {
		for (const trigger of ["resume", "continuation"] as const) {
			const run = new RequestRun("lab");
			run.begin("initial");
			run.begin(trigger);
			assert.equal(copilotUsage(counts, run.finish()), undefined);
		}
	});
});
