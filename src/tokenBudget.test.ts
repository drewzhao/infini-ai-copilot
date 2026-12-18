import assert from "assert/strict";
import {
	computeAdvertisedMaxInputTokens,
	computeLanguageModelTokenBudget,
	computePracticalOutputReserve,
} from "./tokenBudget";

describe("advertised prompt budget policy", () => {
	for (const [context, ceiling, input, output] of [
		[1000000, 120000, 967232, 32768],
		[1048576, 1048576, 1015808, 32768],
		[262144, 32768, 229376, 32768],
		[131072, 8192, 122880, 8192],
		[8192, 81920, 6144, 2048],
		[2, 512, 1, 1],
		[1, 512, 1, 0],
	]) {
		it(`reserves exactly the advertised output for context=${context} and ceiling=${ceiling}`, () => {
			assert.deepEqual(computeLanguageModelTokenBudget(context, ceiling, 4096), {
				maxInputTokens: input,
				maxOutputTokens: output,
			});
			assert.equal(computeAdvertisedMaxInputTokens(context, ceiling), input);
			assert.equal(computePracticalOutputReserve(context, ceiling), output);
			assert.equal(input + output, context);
		});
	}

	it("uses the requested fallback for missing or invalid completion limits", () => {
		for (const limit of [undefined, NaN, Infinity, -1, 0, 0.4]) {
			assert.deepEqual(computeLanguageModelTokenBudget(262144, limit, 4096), {
				maxInputTokens: 258048,
				maxOutputTokens: 4096,
			});
		}
		assert.equal(computeAdvertisedMaxInputTokens(undefined, 512), undefined);
		assert.equal(computeAdvertisedMaxInputTokens(262144, undefined), 258048);
	});

	it("never overstates or undercounts small, odd and large windows", () => {
		for (const context of [3, 7, 103, 4000, 32768, 65536, 128001, 1048576]) {
			for (const ceiling of [undefined, 1, 128, 4096, 32768, context, 1048576]) {
				const { maxInputTokens, maxOutputTokens } = computeLanguageModelTokenBudget(context, ceiling, 4096);
				assert.equal(maxInputTokens + maxOutputTokens, context);
				assert.ok(maxInputTokens > 0 && maxOutputTokens > 0);
				assert.ok(maxOutputTokens <= (ceiling ?? 4096));
			}
		}
	});
});
