import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { matchesToolChoice, models, scenarios, steps } from "./scenarios.mjs";

const cli = fileURLToPath(new URL("./benchmark.mjs", import.meta.url));
test("all cache scenarios exercise production replay and usage with no network or exported payloads", () => {
	const output = execFileSync(process.execPath, [cli, "--runs", "1"], {
		encoding: "utf8",
		env: { ...process.env, GENSTUDIO_API_KEY: "cache-probe-marker" },
	});
	assert.doesNotMatch(output, /cache-probe-marker|signature-|reason-|local-replay-only|lookup_case|sample_101/);
	const { harness, rows, summary } = JSON.parse(output);
	assert.equal(harness, "simulated-vscode-host");
	for (const model of models) {
		const cases = rows.filter((x) => x.model === model);
		assert.deepEqual([...new Set(cases.map((x) => x.scenario))], scenarios);
		assert.equal(cases.filter((x) => x.scenario === "ordinary").length, 10);
		assert.equal(cases.filter((x) => x.scenario === "tools" && x.variant === "tool").length, 20);
		assert.ok(cases.every((x) => !x.error && (x.status === 200 || x.expectedError)));
		assert.ok(cases.every((x) => x.source !== "genstudio"));
		assert.ok(cases.filter((x) => x.status === 200).every((x) => Number.isFinite(x.ttftMs)));
		const choose = (variant) => cases.find((x) => x.variant === variant);
		assert.equal(choose("reloaded").replay.matched, 1);
		assert.equal(choose("reloaded").versusControl.historyChanged, false);
		assert.equal(choose("reversed").versusControl.sameToolSet, true);
		assert.equal(choose("reversed").versusControl.historyChanged, false);
		assert.equal(choose("added").versusControl.sameToolSet, false);
		assert.equal(choose("removed").versusControl.sameToolSet, false);
		assert.equal(choose("omitted").controlRemoved, 1);
		assert.equal(choose("omitted").versusControl.historyChanged, true);
		assert.equal(choose("omitted").status, model.startsWith("glm-") ? 400 : 200);
		assert.equal(summary["fixture/" + model + "/ordinary/normal"].covered, 10);
	}
});

test("raw-order reverses only top-level definitions, even with stable production ordering", () => {
	const { rows } = JSON.parse(
		execFileSync(process.execPath, [cli, "--runs", "2", "--scenario", "raw-order", "--model", "kimi-k3,glm-5.4"], {
			encoding: "utf8",
		})
	);
	const reversed = rows.filter((r) => r.variant === "raw-reversed");
	assert.equal(reversed.length, 4);
	assert.ok(
		reversed.every(
			({ versusControl: d }) =>
				d.sameToolSet && d.toolsChanged && !d.parametersChanged && !d.historyChanged && !d.systemChanged
		)
	);
});

test("unexpected, duplicated, invalid and absent tool calls invalidate a trial", () => {
	const call = { callId: "call_1", name: "lookup_case", input: { case_id: "CASE-1" } };
	const step = { call: true, fixtureId: "CASE-1" };
	assert.ok(matchesToolChoice(step, [call], 1));
	assert.ok(matchesToolChoice({}, [], 0));
	assert.ok(!matchesToolChoice({}, [call], 1));
	assert.ok(!matchesToolChoice(step, [], 0));
	assert.ok(!matchesToolChoice(step, [call, call], 2));
	assert.ok(!matchesToolChoice(step, [call], 0));
	assert.ok(!matchesToolChoice(step, [{ ...call, name: "lookup_module" }], 1));
	assert.ok(!matchesToolChoice(step, [{ ...call, callId: "" }], 1));
	assert.ok(!matchesToolChoice(step, [{ ...call, input: null }], 1));
	assert.ok(!matchesToolChoice(step, [{ ...call, input: { case_id: "CASE-2" } }], 1));
	const cases = steps("tools", 1, "kimi-k3").filter((step) => step.call);
	assert.equal(new Set(cases.map((step) => step.fixtureId)).size, 20);
	assert.equal(new Set(cases.map((step) => JSON.stringify(step.tools))).size, 1);
});
