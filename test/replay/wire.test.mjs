import { evaluate } from "./reports/index.mjs";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { runSession } from "./scenarios/session.mjs";
import { policies } from "../../out/generated/catalogPolicy.generated.js";
import { providerModels as models, protocolFor } from "./mock-server/index.mjs";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import { readTurn, verifyHistory } from "./wire-verifier/index.mjs";

test("every configured replay transport has an independent wire fixture", () => {
	assert.deepEqual(
		Object.fromEntries(Object.entries(policies).flatMap(([id, p]) => p.replay ? [[id, p.replay.transport]] : [])),
		Object.fromEntries(models.map((id) => [id, protocolFor(id) === "chat" ? "openai" : "anthropic"]))
	);
});

for (const id of models) {
	test(id + " replays ordinary + tool reasoning after three independent provider process restarts", async () => {
		const result = await runSession({ id });
		assert.equal(result.complete, true, result.error);
		assert.equal(result.completedRestarts, 3);
		const resumed = result.checks.filter((c) => c.step === "resume");
		assert.equal(resumed.length, 3);
		for (const [i, check] of resumed.entries()) {
			const partsPerTurn = result.protocol === "messages" ? 2 : 1;
			assert.equal(check.ordinary, (2 + i) * partsPerTurn);
			assert.equal(check.tool, partsPerTurn);
			assert.equal(check.expected, check.matched);
			assert.equal(check.expected, (3 + i) * partsPerTurn);
			assert.equal(check.signatures, result.protocol === "messages" ? 3 + i : 0);
			assert.equal(check.turnErrors, 0);
		}
		assert.deepEqual(result.checks.at(-1), {
			step: "new",
			ordinary: 0,
			tool: 0,
			empty: 0,
			expected: 0,
			matched: 0,
			unexpected: 0,
			signatures: 0,
			turnErrors: 0,
		});
	});
}

for (const [protocol, fixture] of [
	["chat", chatFixture],
	["messages", messagesFixture],
]) {
	test(protocol + " rejects malformed data, partial SSE and unfinished tool turns", () => {
		const stream = fixture({ turn: 1, answer: "message", tool: true });
		const end = protocol === "chat" ? stream.lastIndexOf('data: {"choices"') : stream.indexOf("event: message_stop");
		assert.throws(() => readTurn(stream.slice(0, end), protocol), /incomplete/);
		assert.throws(() => readTurn("data: {bad JSON}\n\n" + stream, protocol), /Invalid JSON/);
		assert.throws(() => readTurn('data: {"error":{}}\n\n' + stream, protocol), /incomplete/);
	});
	test(protocol + " verifier never drops missing turns from denominator, or invents reasoning on empty turns", () => {
		const ledger = [false, true, false].map((empty, turn) =>
			readTurn(fixture({ turn, answer: "same", empty }), protocol)
		);
		const noData = verifyHistory([], protocol, ledger);
		assert.equal(noData.expected, protocol === "chat" ? 2 : 4);
		assert.equal(noData.empty, 1);
		assert.equal(noData.turnErrors, 3);
		assert.equal(noData.matched, 0);
		const invented = {
			role: "assistant",
			reasoning_content: "wrong",
			content: [{ type: "thinking", thinking: "wrong" }],
		};
		assert.equal(verifyHistory([invented], protocol, [ledger[1]]).unexpected, 1);
		assert.equal(verifyHistory([invented], protocol, []).unexpected, 1);
	});
}

test("different branch with identical visible text cannot inherit an earlier response", () => {
	const ledger = [0, 1].map((turn) => readTurn(chatFixture({ turn, answer: "OK" }), "chat"));
	const rows = [0, 1].map((turn) => ({
		role: "assistant",
		content: "OK",
		reasoning_content: "synthetic " + turn + " 推理 ",
	}));
	assert.equal(verifyHistory(rows, "chat", ledger).matched, 2);
	assert.equal(verifyHistory([rows[1], rows[0]], "chat", ledger).turnErrors, 2);
	assert.equal(verifyHistory([rows[0], rows[0]], "chat", ledger).turnErrors, 1);
});

test("signature, redaction, block order and characters including whitespace matter", () => {
	const ledger = [readTurn(messagesFixture({ turn: 7, answer: "visible" }), "messages")];
	const thinking = { type: "thinking", thinking: "synthetic 7 推理 ", signature: "signature-7" };
	const redacted = { type: "redacted_thinking", data: "redacted-7" };
	const text = { type: "text", text: "visible" };
	const verify = (content) => verifyHistory([{ role: "assistant", content }], "messages", ledger).turnErrors;
	assert.equal(verify([thinking, redacted, text]), 0);
	assert.equal(verify([thinking, text, redacted]), 1);
	assert.equal(verify([redacted, thinking, text]), 1);
	assert.equal(verify([{ ...thinking, signature: "wrong" }, redacted, text]), 1);
	assert.equal(verify([{ ...thinking, thinking: thinking.thinking.trim() }, redacted, text]), 1);
	assert.equal(verify([thinking, redacted, redacted, text]), 1);
});

test("tool results must refer to exactly the observed calls", () => {
	const ledger = [readTurn(chatFixture({ turn: 1, tool: true }), "chat")];
	const id = "call_abcdefghijklmno_1";
	const assistant = {
		role: "assistant",
		reasoning_content: "synthetic 1 推理 ",
		tool_calls: [{ id, function: { name: "read_marker", arguments: JSON.stringify({ record: 281 }) } }],
	};
	const result = { role: "tool", tool_call_id: id };
	assert.equal(verifyHistory([assistant, result], "chat", ledger).turnErrors, 0);
	assert.equal(verifyHistory([assistant, { ...result, tool_call_id: "other" }], "chat", ledger).turnErrors, 1);
	assert.equal(verifyHistory([assistant, result, result], "chat", ledger).turnErrors, 1);
	assistant.tool_calls[0].function.arguments = JSON.stringify({ record: 282 });
	assert.equal(verifyHistory([assistant, result], "chat", ledger).turnErrors, 1);
});

test("all source records must match, each model independently needs ordinary, tool and applicable signature samples", () => {
	const session = (id, ordinary, tool, signatures, matched = ordinary + tool) => ({
		id,
		protocol: "messages",
		requestedRestarts: 1,
		completedRestarts: 1,
		complete: true,
		checks: [
			{
				step: "resume",
				ordinary,
				tool,
				signatures,
				expected: ordinary + tool,
				matched,
				turnErrors: 0,
				empty: 0,
				unexpected: 0,
			},
		],
	});
	assert.deepEqual(evaluate([session("a", 2, 0, 1), session("a", 1, 1, 1)]).gaps, []);
	assert.deepEqual(evaluate([session("a", 2, 0, 1), session("b", 1, 1, 1)]).gaps, ["a messages tool"]);
	assert.deepEqual(evaluate([session("a", 2, 1, 0)]).gaps, ["a messages signatures"]);
	assert.equal(evaluate([session("a", 2, 1, 1, 1), session("a", 1, 1, 1)]).sessions[0].pass, false);
});
