import assert from "assert/strict";
import { chatUsage, messagesUsage, summarizeUsage } from "./usageMetrics";

describe("service prompt cache accounting", () => {
	it("uses total Chat input and sums the three disjoint Messages input counts", () => {
		const chat = chatUsage({ prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 10 } })!;
		const messages = messagesUsage({
			input_tokens: 50,
			cache_read_input_tokens: 800,
			cache_creation_input_tokens: 50,
			output_tokens: 2,
		})!;
		assert.equal(chat.inputTokens, 100);
		assert.equal(messages.inputTokens, 900);
		const totals = summarizeUsage([
			{ ...chat, transport: "openai", ttftMs: 0 },
			{ ...messages, transport: "anthropic", ttftMs: 20 },
		]);
		assert.deepEqual(totals, {
			requests: 2,
			input: 1000,
			output: 3,
			covered: 2,
			cached: 810,
			written: 50,
			uncached: 190,
			readShare: 0.81,
			meanTtftMs: 10,
		});
	});
	it("counts Qwen Chat cache writes once and keeps reasoning within completion tokens", () => {
		const details = {
			cached_tokens: 710,
			cache_write_tokens: 200,
			cache_creation_input_tokens: 200,
			cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200 },
		};
		const actual = chatUsage({
			prompt_tokens: 1000,
			prompt_tokens_details: details,
			completion_tokens: 40,
			completion_tokens_details: { reasoning_tokens: 30 },
		});
		assert.deepEqual(actual, {
			inputTokens: 1000,
			outputTokens: 40,
			cachedTokens: 710,
			cacheWriteTokens: 200,
			cacheWrite5mTokens: 0,
			cacheWrite1hTokens: 200,
			reasoningTokens: 30,
		});
		assert.equal(summarizeUsage([{ ...actual!, transport: "openai" }]).readShare, 0.71);
	});
	it("accepts the creation alias alone and rejects impossible or malformed Chat usage details", () => {
		const parse = (extra: Record<string, unknown>) =>
			chatUsage({
				prompt_tokens: 100,
				prompt_tokens_details: { cache_creation_input_tokens: 10, ...extra },
				completion_tokens: 9,
				completion_tokens_details: { reasoning_tokens: 10 },
			});
		assert.deepEqual(parse({ cache_creation: { ephemeral_5m_input_tokens: 10 } }), {
			inputTokens: 100,
			outputTokens: 9,
			cacheWriteTokens: 10,
			cacheWrite5mTokens: 10,
		});
		for (const bad of [11, "0", 0.1, null, -1, Infinity]) {
			assert.equal(parse({ cache_creation: { ephemeral_1h_input_tokens: bad } })?.cacheWrite1hTokens, undefined);
		}
		assert.equal(parse({ cache_creation_input_tokens: 101 })?.cacheWriteTokens, undefined);
	});
	it("separates missing and invalid counters from reported misses", () => {
		const unknown = { transport: "openai", ...chatUsage({ prompt_tokens: 100 })! };
		assert.equal(summarizeUsage([unknown]).cached, undefined);
		assert.equal(summarizeUsage([unknown]).readShare, undefined);
		assert.equal(chatUsage({ completion_tokens: 1 }), undefined);
		for (const cached_tokens of [null, -1, "0", 101, 0.5, Infinity, NaN]) {
			assert.equal(
				chatUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens } })?.cachedTokens,
				undefined
			);
		}
		const incomplete = { transport: "anthropic", ...messagesUsage({ input_tokens: 10, cache_read_input_tokens: 5 })! };
		const missing = summarizeUsage([unknown, incomplete]);
		assert.equal(missing.covered, 0);
		assert.equal(missing.readShare, undefined);
		assert.equal(missing.uncached, undefined);
		const mixed = summarizeUsage([unknown, incomplete, { ...unknown, cachedTokens: 0 }]);
		assert.equal(mixed.covered, 1);
		assert.equal(mixed.readShare, 0);
		assert.equal(mixed.uncached, 100);
		assert.equal(mixed.written, undefined);
		assert.equal(mixed.meanTtftMs, undefined);
	});

	it("never infers Messages writes from missing or invalid billing data", () => {
		assert.equal(messagesUsage({ output_tokens: 10 }), undefined);
		assert.equal(messagesUsage({ input_tokens: -1 }), undefined);
		for (const invalid of [undefined, -1, NaN, 0.5, Infinity]) {
			const row = {
				transport: "anthropic",
				...messagesUsage({ input_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: invalid })!,
			};
			assert.equal(row.cacheWriteTokens, undefined);
			assert.equal(summarizeUsage([row]).readShare, undefined);
			const missingRead = {
				transport: "anthropic",
				...messagesUsage({ input_tokens: 80, cache_read_input_tokens: invalid, cache_creation_input_tokens: 0 })!,
			};
			assert.equal(summarizeUsage([missingRead]).readShare, undefined);
		}
		const known = {
			transport: "anthropic",
			...messagesUsage({ input_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })!,
		};
		assert.equal(summarizeUsage([known]).readShare, 0);
		const empty = {
			transport: "anthropic",
			...messagesUsage({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })!,
		};
		assert.equal(summarizeUsage([empty]).readShare, undefined);
	});
});
