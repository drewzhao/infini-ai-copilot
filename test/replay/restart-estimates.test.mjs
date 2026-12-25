import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareRestarts } from "./restart-estimates.mjs";

const copilot = {
	harness: "Copilot",
	before: { hostEstimate: 99, apiInput: 100 },
	resumed: { hostEstimate: 120, apiInput: 200 },
	followUp: { hostEstimate: 211, apiInput: 211 },
};
const local = {
	harness: "Local",
	before: { render: 90, tools: 20, lastInput: null, apiInput: 100 },
	resumed: { render: 50, tools: 10, lastInput: 100, apiInput: 100 },
};

test("reports signed errors and restart deltas independently per harness", () => {
	const [cp, loc] = compareRestarts([copilot, local]);
	assert.deepEqual(cp.resumed, { hostEstimate: 120, apiInput: 200, errorTokens: -80, errorPercent: -40 });
	assert.equal(cp.changePercentagePoints, -39);
	assert.equal(cp.followUp.errorTokens, 0);
	assert.equal(loc.before.hostEstimate, 110);
	assert.equal(loc.resumed.hostEstimate, 100);
	assert.equal(loc.changePercentagePoints, -10);
	assert.ok(!("followUp" in loc));
});

test("rejects missing counts, invalid estimates, mixed harnesses and unapproved fields", () => {
	for (const invalid of [
		[],
		[{ ...copilot, harness: "Unknown" }],
		[{ ...copilot, resumed: local.resumed }],
		[{ ...local, resumed: { ...local.resumed, lastInput: undefined } }],
		[{ ...local, resumed: { ...local.resumed, tools: -1 } }],
		[{ ...local, resumed: { ...local.resumed, render: Number.MAX_SAFE_INTEGER } }],
		[{ ...copilot, resumed: { ...copilot.resumed, apiInput: 0 } }],
		[{ ...copilot, before: { ...copilot.before, hostEstimate: NaN } }],
		[{ ...copilot, before: { ...copilot.before, hostEstimate: 0 } }],
		[{ ...copilot, resumed: { ...copilot.resumed, trace: "secret" } }],
		[{ ...copilot, messages: ["secret"] }],
	])
		assert.throws(() => compareRestarts(invalid));
});

test("the CLI prints only count comparisons and never echoes invalid input", () => {
	const cli = fileURLToPath(new URL("./restart-estimates.mjs", import.meta.url));
	const run = (input) => spawnSync(process.execPath, [cli], { input, encoding: "utf8" });
	const ok = run(JSON.stringify([local]));
	assert.equal(ok.status, 0);
	assert.deepEqual(JSON.parse(ok.stdout), compareRestarts([local]));
	for (const input of ["secret", JSON.stringify([local, { ...copilot, trace: "secret" }])]) {
		const bad = run(input);
		assert.equal(bad.status, 1);
		assert.equal(bad.stdout, "");
		assert.doesNotMatch(bad.stderr, /secret/);
	}
});
