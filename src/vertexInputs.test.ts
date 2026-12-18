import assert from "assert/strict";
import type { LanguageModelChatRequestMessage } from "vscode";
import { nativeReplay } from "./nativeReplay";
import { openAIReplayPrefix } from "./replayFingerprint";
import { ThinkingReplayStore } from "./thinkingReplayStore";
import { validateGeminiRequest, vertexCodec, vertexContents } from "./vertex/codec";
import type { VertexOutput, VertexRequestBody } from "./vertex/vertexTypes";

class Text {
	constructor(readonly value: string) {}
}
class Data {
	constructor(
		readonly data: Uint8Array,
		readonly mimeType: string
	) {}
}
class Tool {
	constructor(
		readonly callId: string,
		readonly name: string,
		readonly input: object
	) {}
}
class Result {
	constructor(
		readonly callId: string,
		readonly content: unknown[]
	) {}
}

const user = (...content: unknown[]): LanguageModelChatRequestMessage => ({ role: 1, content, name: undefined });
const assistant = (...content: unknown[]): LanguageModelChatRequestMessage => ({ role: 2, content, name: undefined });
const image = (value: string, mime = "image/png") => new Data(Buffer.from(value), mime);

describe("Gemini native request validation and tool images", () => {
	const Module = require("module");
	const saved = new Map<string, NodeModule | undefined>();
	let api: import("./vertex/vertexApi").VertexApi;
	before(() => {
		const host = {
			LanguageModelTextPart: Text,
			LanguageModelDataPart: Data,
			LanguageModelToolCallPart: Tool,
			LanguageModelToolResultPart: Result,
			LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
			LanguageModelChatToolMode: { Auto: 1, Required: 2 },
		};
		for (const id of ["./vertex/vertexApi", "./vertex/input", "./openai/openaiApi", "./utils", "./commonApi"]) {
			const key = require.resolve(id);
			saved.set(key, require.cache[key]);
			delete require.cache[key];
		}
		const load = Module._load;
		Module._load = (name: string, ...args: unknown[]) => (name === "vscode" ? host : load(name, ...args));
		try {
			const { VertexApi } = require("./vertex/vertexApi") as typeof import("./vertex/vertexApi");
			api = new VertexApi();
		} finally {
			Module._load = load;
		}
	});
	after(() => {
		for (const [key, cached] of saved) {
			if (cached) require.cache[key] = cached;
			else delete require.cache[key];
		}
	});

	const prompt = user(new Text("Compare screenshots."));
	const toolCalls = assistant(new Tool("a", "snap", { i: 1 }), new Tool("b", "snap", { i: 2 }));
	const history = (value = "one") => [
		prompt,
		toolCalls,
		user(new Result("b", [image("three", "image/jpeg")])),
		user(
			new Result("a", [
				new Text("before"),
				image(value),
				new Text("after"),
				image("two", "image/webp"),
				new Data(Buffer.from('{"ok":true}'), "application/json"),
			])
		),
	];

	it("retains native IDs, image order and text for parallel tools, and fingerprints image bytes", async () => {
		const output: VertexOutput[] = [
			{ callId: "a", part: { functionCall: { id: "up-a", name: "snap", args: { i: 1 } }, thoughtSignature: "signed" } },
			{ callId: "b", part: { functionCall: { id: "up-b", name: "snap", args: { i: 2 } } } },
		];
		const store = new ThinkingReplayStore();
		const replay = (input: LanguageModelChatRequestMessage[]) =>
			nativeReplay(vertexCodec, store, api.visibleHistory(input), "gemini-example", "vertex", "memory:team", true);
		await replay([prompt]).commit(output);
		const visible = api.visibleHistory(history());
		const follow = replay(history());
		const body = api.prepareRequestBody(vertexContents(visible, follow.lookup, true), undefined, { toolMode: 1 });
		assert.deepEqual(
			body.contents[1].parts,
			output.map((o) => o.part)
		);
		assert.deepEqual(body.contents[2].parts, [
			{
				functionResponse: {
					id: "up-a",
					name: "snap",
					response: {
						name: "snap",
						content: ["before", { $ref: "result-0-0.png" }, "after", { $ref: "result-0-1.webp" }, '{"ok":true}'],
					},
					parts: [
						{ inlineData: { mimeType: "image/png", displayName: "result-0-0.png", data: "b25l" } },
						{ inlineData: { mimeType: "image/webp", displayName: "result-0-1.webp", data: "dHdv" } },
					],
				},
			},
			{
				functionResponse: {
					id: "up-b",
					name: "snap",
					response: { name: "snap", content: [{ $ref: "result-1-0.jpeg" }] },
					parts: [{ inlineData: { mimeType: "image/jpeg", displayName: "result-1-0.jpeg", data: "dGhyZWU=" } }],
				},
			},
		]);
		assert.doesNotMatch(JSON.stringify([openAIReplayPrefix(visible), follow.snapshot()]), /b25l|signed|before|up-a/);
		await follow.commit([{ part: { text: "OK", thoughtSignature: "second" } }]);
		for (const value of ["one", "changed"]) {
			const after = [...history(value), assistant(new Text("OK")), user(new Text("Again"))];
			const resumed = replay(after);
			const restored = vertexContents(api.visibleHistory(after), resumed.lookup, true);
			const answer = restored.contents[3].parts[0];
			assert.equal(
				"thoughtSignature" in answer ? answer.thoughtSignature : undefined,
				value === "one" ? "second" : undefined
			);
			resumed.abort();
		}
	});

	it("rejects unsupported or disabled images without fetching URLs or echoing data", () => {
		for (const part of [
			image("", "image/png"),
			image("private", "image/gif"),
			image("private", "image/heic"),
			image("private", "application/octet-stream"),
		]) {
			assert.throws(
				() => api.visibleHistory([prompt, assistant(new Tool("a", "snap", {})), user(new Result("a", [part]))]),
				(e: Error) => /Unsupported Gemini/.test(e.message) && !e.message.includes("private")
			);
		}
		for (const messages of [[user(image("a"))], history()]) {
			assert.throws(() => api.visibleHistory(messages, false), /does not accept images/);
		}
		assert.throws(
			() =>
				vertexContents([
					{ role: "user", content: [{ type: "image_url", image_url: { url: "https://invalid.example/private" } }] },
				]),
			/Unsupported Gemini/
		);
	});

	it("rejects empty messages or model prefill, but accepts image-only prompts, empty results and signed empty text", () => {
		for (const message of [user(), user(new Text("")), user(new Text("  "))])
			assert.throws(() => api.visibleHistory([message]), /Empty Gemini user/);
		const body = (contents: VertexRequestBody["contents"]) => validateGeminiRequest({ contents });
		assert.throws(() => body([]), /Empty/);
		assert.throws(() => body([{ role: "user", parts: [] }]), /Empty/);
		assert.throws(() => body([{ role: "model", parts: [{ text: "Certainly!" }] }]), /must end/);
		assert.doesNotThrow(() => body(vertexContents(api.visibleHistory([user(new Text(""), image("test"))])).contents));
		const input = [prompt, assistant(new Tool("a", "snap", {})), user(new Result("a", []), new Text(""))];
		assert.doesNotThrow(() => body(vertexContents(api.visibleHistory(input)).contents));
		assert.doesNotThrow(() =>
			body([
				{ role: "model", parts: [{ text: "OK" }, { text: "", thoughtSignature: "preserve" }] },
				{ role: "user", parts: [{ text: "Continue" }] },
			])
		);
	});

	it("validates function names and rejects duplicates without changing valid Copilot schemas", () => {
		const request = (...names: string[]) =>
			api.prepareRequestBody({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }, undefined, {
				toolMode: 1,
				tools: names.map((name) => ({
					name,
					description: "Read",
					inputSchema: { type: "object", additionalProperties: false },
				})),
			});
		for (const invalid of ["", "read file", "folder/tool", "a".repeat(129)])
			assert.throws(() => request(invalid), /Invalid Gemini/);
		assert.throws(() => request("snap", "snap"), /Duplicate Gemini/);
		const body = request("mcp:tool.name_v2-test", "x".repeat(128));
		assert.deepEqual(body.tools?.[0].functionDeclarations[0].parametersJsonSchema, {
			type: "object",
			additionalProperties: false,
		});
	});
});
