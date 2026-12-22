import assert from "assert/strict";
import { ReplayDiagnostics, replaySnapshot } from "./replayDiagnostics";
import { resolveReasoningDialectProfile } from "./reasoningDialect";
import type { ThinkingReplayPreflight } from "./thinkingReplay";

function sample(anthropic = false) {
	const id = anthropic ? "glm-5.4" : "kimi-k3";
	const route = anthropic
		? ({
				transport: "anthropic",
				endpointKind: "messages",
				source: "catalog",
				baseUrl: "https://private.invalid",
			} as const)
		: ({
				transport: "openai",
				endpointKind: "chat.completions",
				source: "catalog",
				baseUrl: "https://private.invalid",
			} as const);
	return { id, route, profile: resolveReasoningDialectProfile({ modelId: id, transport: route.transport }) };
}
const preflight: ThinkingReplayPreflight<unknown> = {
	messages: [],
	allRequiredReasoningReplayed: true,
	hasAssistantToolCalls: true,
	hasAssistantMessagesRequiringReplay: true,
	replayedCount: 42,
	observedWithoutReplayPayloadCount: 0,
	missingCallIds: [],
	conflictingCallIds: [],
	missingAssistantMessageIndexes: [],
	conflictingAssistantMessageIndexes: [],
};
const decision = { allowThinkingRoundTrip: true, failLocalReason: undefined };
const reply = { role: "assistant", content: "private message", reasoning_content: "private thought" };
const calls = { ...reply, tool_calls: [{ id: "secret-a" }, { id: "secret-b" }] };
describe("Outgoing reasoning diagnostics", () => {
	it("distinguishes a Claude signature with empty text from a missing or unsigned block", () => {
		const info = sample(true);
		const policy = { ...info, profile: { ...info.profile, replayRisk: "anthropic-signed-best-effort" as const } };
		const measure = (thinking: string, signature?: string) =>
			replaySnapshot(policy, preflight, decision, true, [
				{ role: "assistant", content: [{ type: "thinking", thinking, signature }] },
			]);
		const signed = measure("", "private-signature");
		assert.equal(signed.coverage, "complete");
		assert.equal(signed.signatureOnlyBlocks, 1);
		assert.deepEqual(signed.signedThinkingBlocks, { eligible: 1, included: 0 });
		assert.doesNotMatch(JSON.stringify(signed), /private/);
		assert.equal(measure("unsigned").coverage, "missing");
		assert.equal(measure("").coverage, "missing");
		assert.equal(measure("visible", "private").signedThinkingBlocks?.included, 1);
	});
	it("counts actual messages instead of lookups, empty turns or individual parallel calls", () => {
		const snapshot = replaySnapshot(sample(), { ...preflight, emptyTurnIndexes: [2] }, decision, true, [
			reply,
			calls,
			{ role: "assistant", content: "empty" },
		]);
		assert.equal(snapshot.coverage, "complete");
		assert.deepEqual(snapshot.ordinary, { included: 1, eligible: 1 });
		assert.deepEqual(snapshot.tools, { included: 1, eligible: 1 });
		assert.equal(snapshot.empty, 1);
		assert.doesNotMatch(JSON.stringify(snapshot), /private|secret/);
		const partial = replaySnapshot(sample(), preflight, decision, true, [
			calls,
			{ role: "assistant", content: "no thought" },
		]);
		assert.equal(partial.coverage, "partial");
		assert.deepEqual(partial.ordinary, { included: 0, eligible: 1 });
	});
	it("excludes the right empty Messages turn after parallel tool results are grouped", () => {
		const signed = { type: "thinking", thinking: "private", signature: "signature" };
		const batch = {
			role: "assistant",
			content: [signed, { type: "tool_use", id: "a" }, { type: "tool_use", id: "b" }],
		};
		const results = (...ids: string[]) => ({
			role: "user",
			content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: "done" })),
		});
		const empty = { role: "assistant", content: "No reasoning returned" };
		const followUp = { role: "user", content: "Continue" };
		const next = { role: "assistant", content: [signed, { type: "text", text: "OK" }] };
		const messages = [batch, results("a"), results("b"), empty, followUp, next];
		const before = { ...preflight, messages, emptyTurnIndexes: [3] };
		const grouped = [batch, results("a", "b"), empty, followUp];
		const snap = replaySnapshot(sample(true), before, decision, true, [...grouped, next]);
		assert.equal(snap.empty, 1);
		assert.deepEqual(snap.ordinary, { eligible: 1, included: 1 });
		assert.deepEqual(snap.tools, { eligible: 1, included: 1 });
		assert.equal(snap.coverage, "complete");
		// A genuine omission in the final body must still be visible.
		const missing = replaySnapshot(sample(true), before, decision, true, [
			...grouped,
			{ role: "assistant", content: "OK" },
		]);
		assert.deepEqual(missing.ordinary, { eligible: 1, included: 0 });
		assert.equal(missing.coverage, "partial");
	});
	it("does not retain Messages signatures, redactions, raw session data or endpoints", () => {
		const wire = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "raw-data", signature: "raw-signature" },
					{ type: "redacted_thinking", data: "raw-hidden" },
					{ type: "tool_use", id: "raw-id" },
				],
			},
		];
		const snap = replaySnapshot(sample(true), preflight, decision, false, wire);
		assert.equal(snap.identified, false);
		assert.equal(snap.tools.included, 1);
		assert.deepEqual(snap.signedThinkingBlocks, { included: 1, eligible: 1 });
		assert.doesNotMatch(JSON.stringify(snap), /raw-|private/);
	});
	it("counts signed Messages thinking blocks independently from turns and never stores their contents", () => {
		const wire = [
			{ role: "user", content: [{ type: "thinking", thinking: "private", signature: "private" }] },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private thought 1", signature: "private signature 1" },
					{ type: "thinking", thinking: "private thought 2", signature: "private signature 2" },
					{ type: "thinking", thinking: "private thought 3" },
					{ type: "thinking", thinking: "", signature: "private signature 4" },
					{ type: "redacted_thinking", data: "private data" },
					{ type: "tool_use", id: "private tool ID" },
				],
			},
		];
		const snap = replaySnapshot(sample(true), preflight, decision, true, wire);
		assert.deepEqual(snap.signedThinkingBlocks, { included: 2, eligible: 4 });
		assert.deepEqual(snap.tools, { included: 1, eligible: 1 });
		assert.doesNotMatch(JSON.stringify(snap), /private/);
		assert.equal(replaySnapshot(sample(), preflight, decision, true, wire).signedThinkingBlocks, undefined);
		assert.equal(
			replaySnapshot(sample(true), preflight, { ...decision, failLocalReason: "blocked" }, true, wire)
				.signedThinkingBlocks,
			undefined
		);
	});
	it("separates identity, local rejection, history reset, conflicts and response status", () => {
		const blocked = replaySnapshot(sample(), preflight, { ...decision, failLocalReason: "secret" }, true, [reply]);
		assert.equal(blocked.delivery, "blocked");
		assert.equal(blocked.ordinary?.included, 0);
		assert.doesNotMatch(JSON.stringify(blocked), /secret/);
		assert.equal(
			replaySnapshot(sample(), { ...preflight, conflictingCallIds: ["secret"] }, decision, true, [calls]).coverage,
			"conflict"
		);
		assert.equal(
			replaySnapshot(sample(), preflight, { ...decision, resetThinkingHistory: true }, true, []).coverage,
			"reset"
		);
		assert.equal(
			replaySnapshot(sample(), preflight, { ...decision, allowThinkingRoundTrip: false }, true, [reply]).coverage,
			"disabled"
		);
		assert.equal(replaySnapshot(sample(), preflight, decision, false, []).coverage, "none");
	});
	it("retains the most recent request with history despite background titles and out-of-order completions", () => {
		const d = new ReplayDiagnostics();
		const send = (messages: unknown[]) => d.record(replaySnapshot(sample(), preflight, decision, true, messages));
		const old = send([reply]);
		const recent = send([calls]);
		const title = send([]);
		title("completed");
		recent("failed");
		old("completed");
		assert.equal(d.latest?.delivery, "completed");
		assert.equal(d.lastHistory?.delivery, "failed");
		assert.equal(d.lastHistory?.tools.included, 1);
		send([calls])("cancelled");
		assert.equal(d.lastHistory?.delivery, "cancelled");
	});
});
