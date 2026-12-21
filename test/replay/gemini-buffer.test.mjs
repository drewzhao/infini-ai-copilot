import assert from "node:assert/strict";
import { test } from "node:test";
import { benchmark } from "./gemini-buffer-benchmark.mjs";

test("Gemini gate trades first-text latency for more silent retries, bounded by the byte cap", () => {
	const samples = [
		[128, 500, 2],
		[128, 1500, 3],
		[128, 3000, 1],
		[4097, 100, 1],
	];
	assert.deepEqual(benchmark(samples), [
		{ bufferMs: 0, samples: 4, avgDelayMs: 0, maxDelayMs: 0, recoveredSameText: 3, recoveredChangedText: 0 },
		{ bufferMs: 1000, samples: 4, avgDelayMs: 625, maxDelayMs: 1000, recoveredSameText: 3, recoveredChangedText: 1 },
		{ bufferMs: 2000, samples: 4, avgDelayMs: 1000, maxDelayMs: 2000, recoveredSameText: 3, recoveredChangedText: 2 },
	]);
});
