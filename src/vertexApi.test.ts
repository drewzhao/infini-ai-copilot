import assert from "assert/strict";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import type { VertexOutput, VertexRequestBody } from "./vertex/vertexTypes";
import { vertexCodec, vertexContents, vertexHistory } from "./vertex/codec";
import { nativeReplay } from "./nativeReplay";
import { ThinkingReplayStore } from "./thinkingReplayStore";
import { retryWithoutEmptyTextSignatures } from "./vertex/retry";

const first = { name: "read", args: { file: "a" }, id: "upstream-a" };
const second = { name: "read", args: { file: "b" } };
const actions: VertexOutput[] = [
	{ part: { text: "Reading." } },
	{ part: { functionCall: first, thoughtSignature: "signed-call" }, callId: "local-a" },
	{ part: { functionCall: second }, callId: "local-b" },
];
const question: OpenAIChatMessage = { role: "user", content: "read both" };
const result = (id: string): OpenAIChatMessage => ({
	role: "tool",
	tool_call_id: "local-" + id,
	content: "result " + id,
});
const replay = (store: ThinkingReplayStore, history: OpenAIChatMessage[], scope = "memory:team") =>
	nativeReplay(vertexCodec, store, history, "gemini-example", "vertex", scope, true);

describe("Gemini native replay", () => {
	it("matches split calls and out-of-order results by local ID and replays original native parts", async () => {
		const store = new ThinkingReplayStore();
		await replay(store, [question]).commit(actions);
		const parts = actions.map((item) => vertexCodec.project([item]));
		const visible = vertexHistory([question, ...parts, result("b"), result("a")]);
		const next = replay(store, visible);
		const { contents } = vertexContents(visible, next.lookup, true);
		assert.deepEqual(
			contents[1].parts,
			actions.map((x) => x.part)
		);
		assert.deepEqual(contents[2], {
			role: "user",
			parts: [
				{ functionResponse: { name: "read", id: "upstream-a", response: { name: "read", content: "result a" } } },
				{ functionResponse: { name: "read", response: { name: "read", content: "result b" } } },
			],
		});
		assert.deepEqual(next.snapshot().tools, { included: 1, eligible: 1 });
		assert.doesNotMatch(JSON.stringify(next.snapshot()), /signed-call|local-a|upstream-a/);
		next.abort();
		assert.equal(store.stats().pendingCount, 0);
	});
	it("recovers distinct signatures on sequential calls without borrowing from another history", async () => {
		const store = new ThinkingReplayStore();
		const history: OpenAIChatMessage[] = [question];
		for (const id of ["a", "b"]) {
			const turn = [{ part: { functionCall: first, thoughtSignature: "signature-" + id }, callId: "local-" + id }];
			await replay(store, history).commit(turn);
			history.push(vertexCodec.project(turn), result(id));
		}
		const live = replay(store, history);
		const body = vertexContents(history, live.lookup, true);
		assert.deepEqual(
			body.contents.filter((m) => m.role === "model").map((m) => m.parts[0]),
			[
				{ functionCall: first, thoughtSignature: "signature-a" },
				{ functionCall: first, thoughtSignature: "signature-b" },
			]
		);
		live.abort();
		for (const [items, scope] of [
			[history, "memory:another"],
			[[{ ...question, content: "new instruction" }, ...history.slice(1)], "memory:team"],
			[
				[question, vertexCodec.project([{ part: { functionCall: second }, callId: "local-a" }]), result("a")],
				"memory:team",
			],
		] as const) {
			const session = replay(store, [...items], scope);
			assert.throws(() => vertexContents(items, session.lookup, true), /signature/);
			session.abort();
		}
	});
	it("rejects missing, duplicate, orphaned and unrelated results", () => {
		const model = vertexCodec.project(actions);
		for (const messages of [
			[result("a")],
			[model, result("a")],
			[model, result("a"), result("a")],
			[model, result("a"), result("b"), result("c")],
		])
			assert.throws(() => vertexHistory(messages), /Gemini/);
		assert.equal(vertexCodec.valid([...actions, actions[1]]), false);
		assert.equal(vertexCodec.valid([{ part: { text: "x", functionResponse: { name: "untrusted" } } }]), false);
	});
	it("does not demand a signature from a tool call before a new user turn", () => {
		const history = [
			question,
			vertexCodec.project(actions),
			result("a"),
			result("b"),
			{ role: "user" as const, content: "new question" },
		];
		assert.equal(vertexContents(history, undefined, true).contents[2].parts.length, 2);
	});
	it("keeps images and all system instructions outside model output", () => {
		const body = vertexContents([
			{ role: "system", content: "rule one" },
			{ role: "system", content: "rule two" },
			{
				role: "user",
				content: [
					{ type: "text", text: "what color?" },
					{ type: "image_url", image_url: { url: "data:image/png;base64,AQI=" } },
				],
			},
		]);
		assert.deepEqual(body.systemInstruction?.parts, [{ text: "rule one" }, { text: "rule two" }]);
		assert.deepEqual(body.contents[0].parts, [
			{ text: "what color?" },
			{ inlineData: { mimeType: "image/png", data: "AQI=" } },
		]);
	});
	it("only retries the exact empty-text oneof error and keeps all tool parts", () => {
		const empty = { text: "", thoughtSignature: "optional" };
		const body: VertexRequestBody = {
			contents: [
				{ role: "user", parts: [{ text: "go" }] },
				{ role: "model", parts: [{ text: "OK" }, empty] },
				{ role: "model", parts: [...actions.map((x) => x.part), empty] },
			],
		};
		const snapshot = {
			...replay(new ThinkingReplayStore(), []).snapshot(),
			tools: { included: 1, eligible: 1 },
			ordinary: { included: 1, eligible: 1 },
		};
		const error = "GenerateContentRequest.contents[1].parts[1].data: required oneof field 'data'";
		const retry = retryWithoutEmptyTextSignatures(body, 400, error, snapshot);
		assert.deepEqual(retry?.body.contents[1].parts, [{ text: "OK" }]);
		assert.deepEqual(retry?.body.contents[2], body.contents[2]);
		assert.deepEqual(body.contents[1].parts[1], empty);
		assert.deepEqual(retry?.snapshot.ordinary, { included: 0, eligible: 1 });
		assert.equal(retry?.snapshot.coverage, "partial");
		assert.equal(retry?.snapshot.omittedEmptySignatures, 1);
		for (const message of [
			"invalid",
			error.replace("parts[1]", "parts[0]"),
			error.replace("contents[1]", "contents[2]"),
			error.replace("parts[1]", "parts[8]"),
		]) {
			assert.equal(retryWithoutEmptyTextSignatures(body, 400, message, snapshot), undefined);
		}
		assert.equal(retryWithoutEmptyTextSignatures(body, 503, error, snapshot), undefined);
	});
});

describe("Gemini SSE on a stable host", () => {
	const Module = require("module");
	const saved = new Map<string, NodeModule | undefined>();
	const originalLoad = Module._load;
	const vscode = {
		LanguageModelTextPart: class {
			constructor(readonly value: string) {}
		},
		LanguageModelToolCallPart: class {
			constructor(
				readonly callId: string,
				readonly name: string,
				readonly input: object
			) {}
		},
		CancellationError: class extends Error {},
	};
	beforeEach(() => {
		for (const file of ["./vertex/vertexApi", "./vertex/stream", "./sse", "./commonApi", "./proposedApi", "./utils"]) {
			const id = require.resolve(file);
			saved.set(id, require.cache[id]);
			delete require.cache[id];
		}
		Module._load = (id: string, ...args: unknown[]) => (id === "vscode" ? vscode : originalLoad(id, ...args));
	});
	afterEach(() => {
		Module._load = originalLoad;
		for (const [id, value] of saved) {
			if (value) require.cache[id] = value;
			else delete require.cache[id];
		}
		saved.clear();
	});
	function stream(events: unknown[], cancel = false) {
		const { VertexApi } = require("./vertex/vertexApi") as typeof import("./vertex/vertexApi");
		const api = new VertexApi();
		const parts: unknown[] = [];
		const data = events.map((e) => "data: " + (typeof e === "string" ? e : JSON.stringify(e)) + "\n\n").join("");
		const token = { isCancellationRequested: cancel, onCancellationRequested: () => ({ dispose() {} }) };
		const done = api.processStreamingResponse(new Response(data).body!, { report: (p) => parts.push(p) }, token, true);
		return { api, parts, done };
	}
	const chunk = (parts: unknown[], finishReason?: string) => ({ candidates: [{ content: { parts }, finishReason }] });
	it("separates thoughts, visible text, signed empty text and cumulative usage", async () => {
		const signed = { text: "", thoughtSignature: "opaque" };
		const { api, parts, done } = stream([
			chunk([{ thought: true, text: "internal summary" }]),
			chunk([{ text: "OK" }]),
			chunk([{ text: "" }, signed], "STOP"),
			{ usageMetadata: { promptTokenCount: 122, cachedContentTokenCount: 100 } },
			{ usageMetadata: { candidatesTokenCount: 3, thoughtsTokenCount: 10 } },
		]);
		await done;
		assert.equal(api.responseComplete, true);
		assert.deepEqual(api.output, [{ part: { text: "OK" } }, { part: signed }]);
		assert.equal(JSON.stringify(parts), '[{"value":"OK"}]');
		assert.deepEqual(api.lastUsage, { inputTokens: 122, outputTokens: 13, cachedTokens: 100 });
	});
	it("requires only the first tool signature and never creates a wire ID", async () => {
		const { api, parts, done } = stream([chunk([actions[1].part]), chunk([actions[2].part, { text: "" }], "STOP")]);
		await done;
		assert.equal(parts.length, 2);
		assert.deepEqual(
			api.output.map((o) => o.part),
			[actions[1].part, actions[2].part]
		);
		assert.notEqual(api.output[0].callId, api.output[1].callId);
		assert.notEqual(api.output[0].callId, first.id);
	});
	it("never delivers tools from an invalid or interrupted stream", async () => {
		for (const events of [
			[chunk([actions[2].part], "STOP")],
			[chunk([actions[2].part, actions[1].part], "STOP")],
			[chunk([actions[1].part], "MAX_TOKENS")],
			[chunk([actions[1].part]), "[DONE]"],
			[chunk([actions[1].part], "STOP"), { error: { code: 400 } }],
			[chunk([actions[1].part], "SAFETY")],
			[chunk([{ text: "", thoughtSignature: "signature" }], "STOP")],
			[chunk([{ text: "internal", thought: true }], "STOP")],
			["not-json"],
			[],
			[{ promptFeedback: { blockReason: "SAFETY" } }],
		]) {
			const { api, parts, done } = stream(events);
			await assert.rejects(done);
			assert.equal(parts.length, 0);
			assert.equal(api.responseComplete, false);
		}
		const cancelled = stream([chunk([actions[1].part], "STOP")], true);
		await assert.rejects(cancelled.done);
		assert.deepEqual(cancelled.parts, []);
	});
});
