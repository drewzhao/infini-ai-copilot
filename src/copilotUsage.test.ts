import assert from "node:assert/strict";
import { copilotUsage, measuredInput } from "./copilotUsage";
import { RequestRun } from "./requestDiagnostics";
import { chatUsage, messagesUsage } from "./usageMetrics";

describe("VS Code BYOK token usage", () => {
	const completed = new RequestRun("lab").finish();
	const counts = { inputTokens: 39217, outputTokens: 83, cachedTokens: 9456, reasoningTokens: 32 };

	it("passes inclusive totals and optional breakdowns once without exposing diagnostics", () => {
		const usage = { ...counts, ttftMs: 3, cacheWriteTokens: 120, internal: "private" };
		assert.deepEqual(copilotUsage(usage, completed), {
			prompt_tokens: 39217,
			completion_tokens: 83,
			total_tokens: 39300,
			prompt_tokens_details: { cached_tokens: 9456 },
			completion_tokens_details: { reasoning_tokens: 32 },
		});
	});

	it("satisfies Local's numeric usage check and Copilot's separate input and output counters", () => {
		// Compare the JSON on the wire, where undefined and non-finite counts cannot survive.
		const part = JSON.parse(JSON.stringify(copilotUsage(counts, completed)));
		for (const field of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
			assert.equal(typeof part[field], "number", field);
		}
		assert.equal(part.total_tokens, part.prompt_tokens + part.completion_tokens);
		assert.deepEqual(
			[
				part.prompt_tokens,
				part.completion_tokens,
				part.prompt_tokens_details.cached_tokens,
				part.completion_tokens_details.reasoning_tokens,
			],
			[39217, 83, 9456, 32]
		);
	});

	it("preserves an explicit zero completion count and rejects unsafe totals", () => {
		const run = new RequestRun("lab");
		run.route("lab", "openai");
		run.begin("initial");
		const zero = { inputTokens: 42, outputTokens: 0 };
		const stream = run.headers(200, new Headers())!;
		stream.observe(JSON.stringify({ usage: { prompt_tokens: 42, completion_tokens: 0 } }));
		assert.deepEqual(copilotUsage(zero, run.finish()), {
			prompt_tokens: 42,
			completion_tokens: 0,
			total_tokens: 42,
		});
		assert.equal(copilotUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }, completed), undefined);
	});

	it("shows a measured input without inventing an output or changing host usage", () => {
		const partial = chatUsage({ prompt_tokens: 2048 });
		assert.equal(measuredInput(partial, completed), 2048);
		assert.equal(copilotUsage(partial, completed), undefined);
		for (const inputTokens of [0, -1, 0.5, Infinity, NaN]) {
			assert.equal(measuredInput({ ...counts, inputTokens }, completed), undefined);
		}
		for (const outcome of ["failed", "cancelled", "incomplete"] as const) {
			assert.equal(measuredInput(counts, { ...completed, outcome }), undefined);
		}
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
			total_tokens: 370,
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
			assert.equal(copilotUsage(counts, { ...completed, outcome, attempts: [] }), undefined);
		for (const usage of [
			undefined,
			chatUsage({ prompt_tokens: 21 }),
			{ ...counts, inputTokens: 0 },
			{ ...counts, outputTokens: NaN },
		])
			assert.equal(copilotUsage(usage, completed), undefined);
	});

	it("requires measured, visible chat output for an otherwise incomplete turn", () => {
		const run = new RequestRun("lab");
		run.route("lab", "openai");
		run.begin("initial");
		const stream = run.headers(200, new Headers())!;
		stream.observe(
			JSON.stringify({
				choices: [{ delta: { content: "part" }, finish_reason: "length" }],
				usage: { prompt_tokens: 42, completion_tokens: 7 },
			})
		);
		stream.observe("[DONE]");
		run.delivery.textBytes = 4;
		run.incomplete();
		const record = run.finish();
		const counts = { inputTokens: 42, outputTokens: 7 };
		assert.deepEqual(copilotUsage(counts, record), { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 });
		assert.equal(copilotUsage({ ...counts, outputTokens: 8 }, record), undefined);
		assert.equal(copilotUsage({ ...counts, inputTokens: 41 }, record), undefined);
		for (const outcome of ["failed", "cancelled"] as const)
			assert.equal(copilotUsage(counts, { ...record, outcome }), undefined);
		for (const purpose of ["title-initial", "title-refinement"] as const)
			assert.equal(copilotUsage(counts, { ...record, purpose }), undefined);
		assert.equal(copilotUsage(counts, { ...record, context: { summaryRequest: true } }), undefined);
		for (const change of [{ textBytes: 0 }, { uncertain: true }, { toolsAttempted: 1 }])
			assert.equal(copilotUsage(counts, { ...record, delivery: { ...record.delivery, ...change } }), undefined);
	});

	it("does not replace prompt size with the sum of separately billed continuation requests", () => {
		for (const trigger of ["resume", "continuation"] as const) {
			const run = new RequestRun("lab");
			run.begin("initial");
			run.begin(trigger);
			const report = run.finish();
			assert.equal(copilotUsage(counts, report), undefined);
			assert.equal(measuredInput(counts, report), undefined);
		}
	});
});
