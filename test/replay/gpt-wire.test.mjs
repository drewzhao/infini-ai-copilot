import { test } from "node:test";
import assert from "node:assert/strict";
import { runResponses, responsesLedger } from "./gpt-session.mjs";

test("a user-configured Responses route preserves ordered output, encrypted reasoning and tool results across restarts", async (t) => {
	// Only the isolated worker should make HTTP requests, all to loopback.
	const upstream = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected upstream request"));
	const result = await runResponses();
	assert.equal(upstream.mock.callCount(), 0);
	assert.equal(result.id, "example-reasoner");
	assert.equal(result.complete, true, JSON.stringify(result));
	assert.equal(result.completedRestarts, 3);
	assert.equal(result.discoveries, 4);
	assert.equal(result.completed, 7);
	for (const row of result.checks) {
		assert.equal(row.expectedItems, row.matchedItems);
		assert.equal(row.expected, row.matched);
		assert.equal(row.turnErrors, 0);
	}
	assert.deepEqual(
		result.checks.filter((row) => row.step === "resume").map((row) => [row.matched, row.ordinary, row.tool]),
		[
			[3, 2, 1],
			[4, 3, 1],
			[5, 4, 1],
		]
	);
	assert.equal(result.checks.at(-1).expectedItems, 1);
	assert.equal(result.checks.at(-1).expected, 0);
	assert.doesNotMatch(JSON.stringify(result), /opaque-|summary|read_marker|call_|synthetic/);
});

test("cloud defaults preserve Responses tools and reasoning without manual overrides", async (t) => {
	const upstream = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected upstream request"));
	for (const variant of ["sol", "astra"]) {
		const result = await runResponses({ defaults: true, model: `gpt-6.2-${variant}` });
		assert.equal(result.configuration, "defaults");
		assert.equal(result.complete, true, JSON.stringify(result));
		assert.equal(result.completedRestarts, 3);
		assert.deepEqual(result.checks.filter((row) => row.step === "resume").map((row) => row.matched), [3, 4, 5]);
		assert.ok(result.checks.every((row) => !row.turnErrors && !row.unexpected && row.matched === row.expected));
		assert.equal(result.checks.at(-1).expectedItems, 1);
	}
	const unknown = await runResponses({ defaults: true, model: "example-reasoner" });
	assert.equal(unknown.error, "eligibility");
	assert.equal(unknown.checks.length, 0);
	assert.equal(upstream.mock.callCount(), 0);
});

test("distinguishes missing completion from a wrong or repeated tool call", () => {
	const ledger = responsesLedger();
	const invalid = { type: "function_call", name: "read_marker", call_id: "id", arguments: '{"record":282}' };
	const frame = "data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [invalid] } });
	assert.throws(() => ledger.record("data: [DONE]", { name: "call" }), { message: "output" });
	assert.throws(() => ledger.record(frame, { name: "call" }), { message: "call" });
	assert.throws(() => ledger.record(frame, { name: "result" }), { message: "unexpected call" });
});

test("wire verifier rejects reordered, incomplete or substituted items including mismatched file content", () => {
	const ask = { role: "user", content: "read" };
	const reasoning = { type: "reasoning", encrypted_content: "unmodified", summary: [] };
	const call = { type: "function_call", call_id: "abc", name: "read_marker", arguments: '{"record":281}' };
	const response = { type: "function_call_output", call_id: "abc", output: "value" };
	const original = [ask, reasoning, call, response];
	function verify(input) {
		const ledger = responsesLedger();
		ledger.check([ask], { name: "call", prompt: "read" });
		ledger.record(
			"data: " +
				JSON.stringify({ type: "response.completed", response: { status: "completed", output: [reasoning, call] } }),
			{ name: "call" }
		);
		return ledger.check(input, { name: "result", expected: "value" }).turnErrors;
	}
	assert.equal(verify(original), 0);
	for (const mismatch of [
		[ask, call, reasoning, response],
		[ask, call, response],
		[...original, reasoning],
		[ask, { ...reasoning, encrypted_content: "modified" }, call, response],
		[ask, reasoning, { ...call, arguments: '{"record":282}' }, response],
		[ask, reasoning, call, { ...response, output: "wrong" }],
		[ask, reasoning, call, { ...response, call_id: "bad" }],
	])
		assert.equal(verify(mismatch), 1);
});
