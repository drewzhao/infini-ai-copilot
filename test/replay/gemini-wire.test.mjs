import assert from "node:assert/strict";
import { test } from "node:test";
import { runGemini, httpEvidence } from "./gemini-session.mjs";
import { geminiLedger, signatureRetry } from "./gemini-wire.mjs";

test("native Gemini provider resumes parallel tools and ordinary signed text in separate processes", async (t) => {
	const upstream = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected upstream request"));
	const result = await runGemini();
	assert.equal(result.harness, "simulated-vscode-host");
	assert.equal(upstream.mock.callCount(), 0);
	assert.equal(result.complete, true, JSON.stringify(result));
	assert.equal(result.completedRestarts, 2);
	assert.equal(result.discoveries, 3);
	assert.deepEqual(
		result.checks.map((x) => x.calls),
		[0, 1, 0, 2, 0, 0]
	);
	assert.deepEqual(
		result.checks.slice(-2).map((x) => [x.ordinary, x.tool, x.responses]),
		[
			[2, 2, 3],
			[3, 2, 3],
		]
	);
	assert.equal(result.usage.output, 102);
	assert.equal(result.repeatedPrefix.covered, 5);
	assert.equal(result.repeatedPrefix.cached, 24000);
	assert.doesNotMatch(
		JSON.stringify(result),
		/native-|read_north|read_south|thoughtSignature|apiKey|session-id|Sample /
	);
});

test("native Gemini live mode rejects absent, wildcard and redirected model IDs before discovery", async (t) => {
	const upstream = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected upstream request"));
	for (const model of [
		undefined,
		"*",
		"gemini-*",
		"gemini-x/../../external",
		"gemini-abc?key=secret",
		"gemini-x@host",
		"gemini-foo..bar",
	]) {
		await assert.rejects(runGemini({ live: true, model }), /exact Gemini/);
	}
	assert.equal(upstream.mock.callCount(), 0);
});

const tools = [
	{
		functionDeclarations: ["read_north", "read_south"].map((name) => ({
			name,
			parametersJsonSchema: { type: "object", additionalProperties: false },
		})),
	},
];
test("rejects Copilot schemas in the restricted Gemini parameters field or with constraints stripped", () => {
	for (const schema of [
		{ parameters: { type: "object", additionalProperties: false } },
		{ parametersJsonSchema: { type: "object" } },
		{ parametersJsonSchema: { type: "object", additionalProperties: false }, parameters: {} },
	]) {
		const body = structuredClone({ tools });
		body.tools[0].functionDeclarations[0] = { name: "read_north", ...schema };
		assert.throws(() => geminiLedger().check(body, {}), /tool JSON Schema/);
	}
});
const stream = (parts) =>
	"data: " + JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
test("wire checks catch misplaced signatures, invented IDs, swapped tool results and changed markers", () => {
	const ledger = geminiLedger();
	const calls = [
		{ name: "read_north", args: { record: 2 } },
		{ name: "read_south", args: { record: 3 } },
	];
	const parts = [
		{ functionCall: { ...calls[0], id: "real-id" }, thoughtSignature: "opaque" },
		{ functionCall: { ...calls[1] } },
	];
	const contents = [
		{ role: "user", parts: [{ text: "read" }] },
		{ role: "model", parts },
		{
			role: "user",
			parts: [
				{ functionResponse: { name: "read_north", id: "real-id", response: { content: "A" } } },
				{ functionResponse: { name: "read_south", response: { content: "B" } } },
			],
		},
	];
	const check = (contents) => ledger.check({ tools, contents }, { name: "result", results: { 2: "A", 3: "B" } });
	ledger.record(stream(parts), { prompt: "read", calls });
	assert.equal(check(contents).responses, 2);
	for (const mutate of [
		(x) => x[1].parts.reverse(),
		(x) => delete x[1].parts[0].thoughtSignature,
		(x) => (x[1].parts[1].thoughtSignature = "opaque"),
		(x) => (x[1].parts[1].functionCall.id = "local-id"),
		(x) => (x[2].parts[0].functionResponse.name = "unknown_tool"),
		(x) => (x[2].parts[0].functionResponse.id = "wrong"),
		(x) => (x[2].parts[1].functionResponse.response.content = "A"),
		(x) => x[2].parts.reverse(),
		(x) => x.push({ role: "user", parts: [x[2].parts.pop()] }),
	]) {
		const copy = structuredClone(contents);
		mutate(copy);
		assert.throws(() => check(copy));
	}
});

test("wire checks reject a truncated stream, stale calls, and a model returning only the first call", () => {
	const ledger = geminiLedger();
	const call = { name: "read_north", args: { record: 2 } };
	const frame = stream([{ functionCall: call }]);
	assert.throws(() => ledger.record(frame.replace(',"finishReason":"STOP"', ""), { calls: [call] }), /incomplete/);
	assert.throws(() => ledger.record(frame, {}), /unexpected calls/);
	assert.throws(() => ledger.record(frame, { calls: [call, call] }), /unexpected calls/);
});

test("HTTP diagnostics only retain the status code and a well-formed trace", () => {
	const trace = "00-" + "1".repeat(32) + "-" + "2".repeat(16) + "-01";
	const response = new Response("private body", {
		status: 400,
		headers: {
			traceresponse: "Bearer should-never-appear",
			traceparent: trace,
			"x-request-id": "private request id",
		},
	});
	assert.deepEqual(httpEvidence(response), { status: 400, trace });
	response.headers.delete("traceparent");
	assert.deepEqual(httpEvidence(response), { status: 400 });
	assert.equal(response.bodyUsed, false);
});

test("preserves a signed empty final part but omits an empty stream delimiter", () => {
	const ledger = geminiLedger();
	const signed = { text: "", thoughtSignature: "last" };
	const text = { text: "answer" };
	ledger.record(stream([text, { text: "" }, signed]), { prompt: "read" });
	const check = (parts) =>
		ledger.check(
			{
				tools,
				contents: [
					{ role: "user", parts: [{ text: "read" }] },
					{ role: "model", parts },
					{ role: "user", parts: [{ text: "again" }] },
				],
			},
			{ name: "next", prompt: "again" }
		);
	assert.equal(check([text, signed]).ordinary, 1);
	assert.throws(() => check([text]));
	assert.throws(() => check([{ ...text, thoughtSignature: "last" }]));
	assert.throws(() => check([text, { text: "" }, signed]));
});

test("provider retries one rejected empty text signature without losing signed calls or changing the stored replay", async (t) => {
	const upstream = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected upstream request"));
	const result = await runGemini({ simulateRejection: true });
	assert.equal(upstream.mock.callCount(), 0);
	assert.equal(result.complete, true, JSON.stringify(result));
	assert.equal(result.requests.length, 7);
	assert.deepEqual(
		result.requests.slice(4, 6).map(({ step, status, trace, sentSignatures }) => [step, status, trace, sentSignatures]),
		[
			["parallel-result", 400, "1".repeat(32), 4],
			["parallel-result", 200, "2".repeat(32), 2],
		]
	);
	const retried = result.checks[4];
	assert.equal(retried.attemptedSignatures, 4);
	assert.equal(retried.omittedSignatures, 2);
	assert.equal(retried.signatures, 2);
	assert.equal(retried.ordinary, 0);
	assert.equal(retried.tool, 2);
	assert.equal(result.checks[5].signatures, 5);
	assert.equal(result.usage.requests, 6);
	assert.doesNotMatch(JSON.stringify(result), /private detail|contents\[|required oneof|thoughtSignature|read_north/);
});

test("signature retry guard permits only the exact ordinary empty text omission", () => {
	const signed = { text: "", thoughtSignature: "omit" };
	const original = {
		contents: [
			{ role: "user", parts: [{ text: "first" }] },
			{ role: "model", parts: [{ text: "answer", thoughtSignature: "keep" }, signed] },
			{ role: "user", parts: [{ text: "second" }] },
			{
				role: "model",
				parts: [
					{ text: "tool turn" },
					{ functionCall: { name: "read_north", args: { record: 2 } }, thoughtSignature: "call" },
					signed,
				],
			},
		],
		tools,
	};
	const raw = JSON.stringify(original);
	const check = { ordinary: 2, tool: 2, signatures: 4 };
	const retry = signatureRetry(raw, "contents[1].parts[1].data: required oneof field", check);
	const expected = structuredClone(original);
	expected.contents[1].parts.pop();
	assert.equal(retry(JSON.stringify(expected)).signatures, 3);
	for (const change of [
		(x) => x.contents[3].parts.pop(),
		(x) => (x.contents[1].parts[0].thoughtSignature = "replaced"),
		(x) => (x.contents[0].parts[0].text = "other"),
		(x) => x.tools[0].functionDeclarations.reverse(),
	]) {
		const copy = structuredClone(expected);
		change(copy);
		assert.throws(() => retry(JSON.stringify(copy)), /modified signature retry/);
	}
	assert.throws(() => retry(raw), /modified signature retry/);
	for (const location of ["contents[1].parts[0]", "contents[3].parts[2]", "contents[9].parts[0]"]) {
		assert.throws(() => signatureRetry(raw, location + ".data: required oneof field", check), /ineligible/);
	}
});
