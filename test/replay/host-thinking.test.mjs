import assert from "node:assert/strict";
import { test } from "node:test";
import vscode from "./provider.cjs";
import { runSession } from "./scenarios/session.mjs";
import { runResponses } from "./gpt-session.mjs";
import { runGemini } from "./gemini-session.mjs";

// A missing fixture would let all four wire checks pass with the same input.
test("the host only truncates or loses thinking on restored assistant turns", (t) => {
	t.after(() => delete vscode.LanguageModelThinkingPart);
	const user = { role: 1, parts: [{ kind: "text", value: "Question" }] };
	const reply = { role: 2, parts: [{ kind: "text", value: "Answer" }] };
	const history = [user, reply];
	const chunks = ["first", " second"];
	assert.equal(vscode.LanguageModelThinkingPart, undefined);
	for (const [mode, expected] of [
		["lost", []],
		["partial", [chunks[0]]],
		["full", [chunks]],
	]) {
		const restore = vscode.historyReader(history, mode, () => chunks);
		const inputs = [...history, user, reply].map(restore);
		const thinking = inputs.map(({ content }) =>
			content.filter((p) => p instanceof vscode.LanguageModelThinkingPart).map((p) => p.value)
		);
		assert.deepEqual(thinking, [[], expected, [], [chunks]]);
	}
});

// Each verifier compares the complete ordered reasoning or signature history
// to the original stream and rejects missing, duplicated or altered parts.
for (const hostThinking of [undefined, "lost", "partial", "full"]) {
	const host = hostThinking ? hostThinking + " thinking history after restart" : "no thinking API";
	for (const [protocol, run, ordinary, tool] of [
		["Chat Completions", () => runSession({ id: "kimi-k3", restarts: 1, hostThinking }), 2, 1],
		["Messages", () => runSession({ id: "glm-5.4", restarts: 1, hostThinking }), 4, 2],
		["Responses", () => runResponses({ hostThinking }), 2, 1],
		["Gemini", () => runGemini({ hostThinking }), 3, 2],
	]) {
		test(protocol + " replays ordinary and tool history exactly once with " + host, async (t) => {
			t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected upstream request"));
			const result = await run();
			assert.equal(result.complete, true, JSON.stringify(result));
			assert.ok(result.completedRestarts >= 1);
			const resumed = result.checks.find((check) => check.step === "resume");
			assert.equal(resumed.ordinary, ordinary);
			assert.equal(resumed.tool, tool);
			assert.equal(resumed.matched ?? resumed.signatures, ordinary + tool);
			if (protocol === "Messages") assert.equal(resumed.signatures, 3);
		});
	}
}
