import assert from "assert/strict";
import { summarizeUsage } from "./usageMetrics";
import {
	isNativeGeminiModel,
	vertexEffortLevels,
	vertexImagePart,
	vertexThinkingConfig,
	vertexUsage,
} from "./vertex/vertexOptions";

describe("native Gemini generation options", () => {
	it("offers only verified levels per model and leaves unknown IDs untouched", () => {
		for (const id of ["gemini-3.1-flash-lite-preview", "gemini-3.5-flash", "gemini-3.5-flash-lite"]) {
			assert.equal(isNativeGeminiModel(id), true);
			const levels = vertexEffortLevels(id);
			assert.deepEqual(levels, ["minimal", "low", "medium", "high"]);
			assert.deepEqual(vertexThinkingConfig({ reasoningEffort: "minimal" }, levels), {
				includeThoughts: true,
				thinkingLevel: "MINIMAL",
			});
		}
		for (const id of ["gemini-3.8-flash", "gemini-4-argon"]) {
			const levels = vertexEffortLevels(id);
			assert.deepEqual(levels, ["low", "medium", "high"]);
			assert.deepEqual(vertexThinkingConfig({ reasoningEffort: "minimal" }, levels), { includeThoughts: true });
		}
		const extended = vertexEffortLevels("gemini-4-hydrogen");
		assert.deepEqual(extended, ["low", "medium", "high", "xhigh"]);
		assert.deepEqual(vertexThinkingConfig({ reasoningEffort: "xhigh" }, extended), {
			includeThoughts: true,
			thinkingLevel: "XHIGH",
		});
		for (const id of ["Gemini-3.8-Flash", "gemini-3.5-flash-other", "alias/gemini-4-argon", "custom-model"]) {
			assert.equal(isNativeGeminiModel(id), false);
			assert.deepEqual(vertexEffortLevels(id), []);
			assert.equal(vertexThinkingConfig({ reasoningEffort: "high" }, vertexEffortLevels(id)), undefined);
		}
	});

	it("requests optional summaries without forcing a level or disabling reasoning", () => {
		const levels = vertexEffortLevels("gemini-3.8-flash");
		assert.deepEqual(vertexThinkingConfig({}, levels), { includeThoughts: true });
		assert.deepEqual(vertexThinkingConfig({ thinkingMode: "disabled" }, levels), { includeThoughts: false });
		assert.deepEqual(vertexThinkingConfig({ reasoningEffort: "max" }, levels), { includeThoughts: true });
		for (const level of levels) {
			assert.deepEqual(vertexThinkingConfig({ reasoningEffort: level, thinkingMode: "enabled" }, levels), {
				includeThoughts: true,
				thinkingLevel: level.toUpperCase(),
			});
		}
	});

	it("encodes only the selected image bytes and normalizes the MIME type", () => {
		const image = Uint8Array.of(0, 1, 2, 3, 4).subarray(1, 4);
		for (const mimeType of ["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"]) {
			assert.deepEqual(vertexImagePart(mimeType, image), { inlineData: { mimeType, data: "AQID" } });
		}
		assert.equal(vertexImagePart("IMAGE/JPG; name=example.jpg", image)?.inlineData.mimeType, "image/jpeg");
		assert.equal(vertexImagePart("image/svg+xml", image), undefined);
		assert.equal(vertexImagePart("text/plain", image), undefined);
		assert.equal(vertexImagePart("image/png", new Uint8Array()), undefined);
	});
});

describe("native Gemini token accounting", () => {
	it("counts cached input once and separates tool-use input from reasoning output", () => {
		assert.deepEqual(
			vertexUsage({
				promptTokenCount: 100,
				cachedContentTokenCount: 70,
				toolUsePromptTokenCount: 5,
				candidatesTokenCount: 6,
				thoughtsTokenCount: 12,
				totalTokenCount: 123,
			}),
			{ inputTokens: 105, cachedTokens: 70, outputTokens: 18, reasoningTokens: 12 }
		);
	});

	it("excludes absent cache counters from the measured ratio while counting explicit zero", () => {
		const records = [
			{ promptTokenCount: 500 },
			{ promptTokenCount: 100, cachedContentTokenCount: 0 },
			{ promptTokenCount: 100, cachedContentTokenCount: 50 },
		].map((metadata) => ({
			transport: "vertex",
			...vertexUsage(metadata)!,
		}));
		const totals = summarizeUsage(records);
		assert.equal(totals.input, 700);
		assert.equal(totals.covered, 2);
		assert.equal(totals.readShare, 0.25);
		assert.equal(totals.written, undefined);
	});

	it("rejects incomplete and invalid counts without inferring cache misses", () => {
		for (const invalid of [null, -1, "0", 0.5, Infinity, NaN]) {
			assert.equal(vertexUsage({ promptTokenCount: invalid }), undefined);
			assert.deepEqual(vertexUsage({ promptTokenCount: 8, cachedContentTokenCount: invalid }), {
				inputTokens: 8,
				outputTokens: 0,
			});
		}
		assert.equal(vertexUsage(undefined), undefined);
		assert.equal(vertexUsage({ totalTokenCount: 37 }), undefined);
		assert.equal(vertexUsage({ promptTokenCount: 8, cachedContentTokenCount: 9 })?.cachedTokens, undefined);
	});
});
