import { RequestRun } from "./requestDiagnostics";
import assert from "assert/strict";
import type { AnthropicContentBlock, AnthropicMessage, AnthropicRequestBody } from "./anthropic/anthropicTypes";
import { preparePromptCaching } from "./anthropic/promptCaching";
import { anthropicReplayPrefix } from "./anthropicReplay";
import { applyAnthropicThinkingReplay } from "./thinkingReplay";
import { resolveReasoningDialectProfile } from "./reasoningDialect";

const Module = require("module") as any;

function withVscodeMock<T>(fn: () => T): T {
	const originalLoad = Module._load;
	const vscodeMock = {
		version: "1.151.0",
		env: { appName: "VS Code" },
		CancellationError: class CancellationError extends Error {
			constructor() {
				super("Cancelled");
			}
		},
		workspace: {
			getConfiguration: () => ({
				get: (_key: string, defaultValue?: unknown) => defaultValue,
			}),
		},
		LanguageModelChatMessageRole: {
			User: 1,
			Assistant: 2,
		},
		LanguageModelChatToolMode: {
			Required: 1,
		},
		LanguageModelTextPart: class LanguageModelTextPart {
			constructor(readonly value: string) {}
		},
		LanguageModelDataPart: class LanguageModelDataPart {
			constructor(
				readonly data: Uint8Array,
				readonly mimeType: string
			) {}
		},
		LanguageModelToolCallPart: class LanguageModelToolCallPart {
			constructor(
				readonly callId: string,
				readonly name: string,
				readonly input: unknown
			) {}
		},
	};
	Module._load = (request: string, parent: unknown, isMain: boolean) => {
		if (request === "vscode") {
			return vscodeMock;
		}
		return originalLoad(request, parent, isMain);
	};
	try {
		return fn();
	} finally {
		Module._load = originalLoad;
	}
}

function loadAnthropicApi() {
	for (const id of [
		"./utils",
		"./modelConfiguration",
		"./proposedApi",
		"./commonApi",
		"./sse",
		"./thinkingReplayStore",
		"./anthropic/anthropicApi",
	]) {
		delete require.cache[require.resolve(id)];
	}
	return withVscodeMock(() => ({
		TextPart: (require("vscode") as typeof import("vscode")).LanguageModelTextPart,
		anthropic: require("./anthropic/anthropicApi") as typeof import("./anthropic/anthropicApi"),
		replayStore: require("./thinkingReplayStore") as typeof import("./thinkingReplayStore"),
	}));
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
}

function token() {
	return {
		get isCancellationRequested() {
			return false;
		},
		onCancellationRequested: () => ({ dispose() {} }),
	};
}

describe("Anthropic Messages prompt caching", () => {
	const user = (text: string): AnthropicMessage => ({ role: "user", content: [{ type: "text", text }] });
	const marker = { type: "ephemeral" } as const;

	it("keeps independent system instructions scoped to one conversion", () => {
		const { anthropic, TextPart } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();
		const options = { includeReasoningInRequest: false, supportParameters: "" };
		const ask = { role: 1 as const, name: undefined, content: [new TextPart("start")] };
		// System is not part of the stable TypeScript enum.
		const system = (...parts: string[]) => ({
			role: 3 as typeof ask.role,
			name: undefined,
			content: parts.map((part) => new TextPart(part)),
		});
		const first = api.convertInput([system("one", "two"), system(" "), system("three"), ask], options);
		assert.deepEqual(api.convertInput([ask], options), { messages: [user("start")] });
		assert.deepEqual(first, {
			system: [
				{ type: "text", text: "one\ntwo" },
				{ type: "text", text: "three" },
			],
			messages: [user("start")],
		});
	});

	it("moves Claude breakpoints across short turns and grouped results without changing signed history", () => {
		const { anthropic } = loadAnthropicApi();
		const calls = Array.from({ length: 24 }, (_, i) => ({
			type: "tool_use" as const,
			id: String(i),
			name: "read",
			input: { cache_control: "argument" },
		}));
		const messages: AnthropicMessage[] = [
			user("earlier ".repeat(200)),
			{ role: "assistant", content: "done" },
			user("continue"),
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "reason", signature: "sig" },
					{ type: "redacted_thinking", data: "opaque" },
					...calls,
				],
			},
			...calls.map(
				({ id }): AnthropicMessage => ({
					role: "user",
					content: [{ type: "tool_result", tool_use_id: id, content: "result " + id }],
				})
			),
		];
		const grouped: AnthropicRequestBody = new anthropic.AnthropicApi().prepareRequestBody(
			{ model: "claude-example", messages },
			undefined,
			{ toolMode: 1 }
		);
		const before = structuredClone(grouped);
		const { body: wire, requestedTtl } = preparePromptCaching(grouped);
		assert.equal(requestedTtl, "5m");
		assert.equal(wire.messages.length, 5);
		assert.deepEqual(wire.messages[0], messages[0]);
		assert.deepEqual(wire.messages[2].content, [{ type: "text", text: "continue", cache_control: marker }]);
		assert.deepEqual(wire.messages[3], messages[3]);
		const results = wire.messages[4].content;
		assert.ok(Array.isArray(results));
		assert.deepEqual(
			results.filter((b) => "cache_control" in b),
			[{ type: "tool_result", tool_use_id: "23", content: "result 23", cache_control: marker }]
		);
		assert.deepEqual(grouped, before);
		assert.deepEqual(anthropicReplayPrefix(wire.messages), anthropicReplayPrefix(before.messages));
		assert.deepEqual(preparePromptCaching(wire, "1h"), { body: wire });
		const extended = preparePromptCaching(grouped, "1h");
		assert.equal(extended.requestedTtl, "1h");
		const batch = extended.body.messages[4].content;
		assert.ok(Array.isArray(batch));
		assert.deepEqual(batch.at(-1), { ...results[23], cache_control: { ...marker, ttl: "1h" } });
		assert.deepEqual(extended.body.messages[3], messages[3]);
		assert.deepEqual(grouped, before);
	});

	it("does not overwrite explicit policies or request 1h without an eligible breakpoint", () => {
		const body = { model: "claude-example", messages: [user("hi")] };
		for (const value of [undefined, "60m", 3600, true, {}, "1H"]) {
			assert.deepEqual(preparePromptCaching(body, value), preparePromptCaching(body, "5m"));
		}
		const explicit = { ...body, cache_control: marker };
		assert.deepEqual(preparePromptCaching(explicit, "1h"), { body: explicit });
		assert.equal(preparePromptCaching({ ...body, messages: [user(" ")] }, "1h").requestedTtl, undefined);
	});

	it("keeps other Messages providers on early or long text and reserves one slot for system", () => {
		const body: AnthropicRequestBody = {
			model: "glm-5.4",
			system: [{ type: "text", text: "instructions" }],
			tools: [{ name: "lookup", input_schema: {} }],
			messages: [user("first"), ...Array.from({ length: 4 }, () => user("x".repeat(1025))), user("short")],
		};
		const { body: wire, requestedTtl } = preparePromptCaching(body, "1h");
		assert.equal(requestedTtl, undefined);
		assert.deepEqual(wire.tools, body.tools);
		assert.deepEqual(wire.system, [{ type: "text", text: "instructions", cache_control: marker }]);
		assert.deepEqual(
			wire.messages.map(({ content }) => Array.isArray(content) && "cache_control" in content[0]),
			[false, false, true, true, true, false]
		);
	});
});

describe("AnthropicApi.prepareRequestBody MiniMax request controls", () => {
	it("always sends reasoning_split for MiniMax models", () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();

		const body = api.prepareRequestBody(
			{
				model: "minimax-m2.7",
				messages: [],
				stream: true,
				max_tokens: 16,
			},
			{ id: "minimax-m2.7" } as any,
			{ modelOptions: {}, tools: [] } as any
		);

		assert.equal(body.reasoning_split, true);
	});

	it("keeps manually routed Kimi Anthropic requests in safe-off thinking mode", () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();

		const body = api.prepareRequestBody(
			{
				model: "kimi-k2.6",
				messages: [],
				stream: true,
				max_tokens: 1024,
			},
			{ id: "kimi-k2.6" } as any,
			{ modelOptions: {}, tools: [] } as any
		);

		assert.deepEqual(body.thinking, { type: "disabled" });
		assert.equal(body.output_config, undefined);
	});

	it("keeps DeepSeek V4 Anthropic tool-call requests in safe-off thinking mode", () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();

		const body = api.prepareRequestBody(
			{
				model: "deepseek-v4-pro",
				messages: [],
				stream: true,
				max_tokens: 1024,
			},
			{ id: "deepseek-v4-pro" } as any,
			{
				modelOptions: {},
				tools: [
					{
						name: "get_weather",
						description: "Weather",
						inputSchema: {
							type: "object",
							properties: { city: { type: "string" } },
							required: ["city"],
						},
					},
				],
			} as any
		);

		assert.deepEqual(body.thinking, { type: "disabled" });
		assert.equal(body.output_config, undefined);
	});

	it("sanitizes Kimi tool schemas before sending Anthropic Messages requests", () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();

		const body = api.prepareRequestBody(
			{
				model: "kimi-k2.6",
				messages: [],
				stream: true,
				max_tokens: 1024,
			},
			{ id: "kimi-k2.6" } as any,
			{
				modelOptions: {},
				tools: [
					{
						name: "search",
						description: "Search",
						inputSchema: {
							type: "object",
							properties: {
								query: { enum: ["", "code"] },
							},
						},
					},
				],
			} as any
		);

		assert.deepEqual(body.tools?.[0]?.input_schema, {
			type: "object",
			properties: {
				query: {
					type: "string",
					enum: ["code"],
				},
			},
		});
	});
});

describe("AnthropicApi parallel tool result grouping", () => {
	const assistant = (...ids: string[]): AnthropicMessage => ({
		role: "assistant",
		content: ids.map((id) => ({ type: "tool_use", id, name: "view", input: { path: id } })),
	});
	const user = (...content: AnthropicContentBlock[]): AnthropicMessage => ({ role: "user", content });
	const calls = assistant("a", "b");
	const a = { type: "tool_result", tool_use_id: "a", content: "147" } as const;
	const b = {
		type: "tool_result" as const,
		tool_use_id: "b",
		content: [{ type: "text" as const, text: "read failed" }],
		is_error: true,
		cache_control: { type: "ephemeral" as const },
	};
	const next = { type: "text", text: "continue" } as const;

	function wire(messages: AnthropicMessage[]) {
		const { anthropic } = loadAnthropicApi();
		const body = { model: "glm-5.3", messages };
		const before = structuredClone(messages);
		const sent = new anthropic.AnthropicApi().prepareRequestBody(body, undefined, { toolMode: 1 });
		assert.deepEqual(messages, before);
		return sent.messages;
	}

	it("keeps errors and cache markers and puts the last message's text after all results", () => {
		assert.deepEqual(wire([calls, user(a), user(next, b)]), [calls, user(a, b, next)]);
	});

	it("preserves grouped results and separates sequential calls and later user instructions", () => {
		const later = [user(next), assistant("c"), user({ ...a, tool_use_id: "c" })];
		const expected = [calls, user(a, b), ...later];
		assert.deepEqual(wire(expected), expected);
		assert.deepEqual(wire([calls, user(a), user(b), ...later]), expected);
	});

	it("keeps a later final error for a running tool in its original turn", () => {
		const running = { type: "tool_result", tool_use_id: "b", status: "running", content: "" } as const;
		const later: AnthropicMessage[] = [{ role: "assistant", content: "Waiting" }, user(b)];
		assert.deepEqual(wire([calls, user(a), user(running), ...later]), [calls, user(a, running), ...later]);
	});

	it("leaves interrupted, incomplete and ambiguous batches unchanged", () => {
		for (const messages of [
			[calls, user(a), user(next), user(b)],
			[calls, user(a, next), user(b)],
			[calls, user(a), assistant("b"), user(b)],
			[assistant("a", "b", "c"), user(a), user(b)],
			[assistant("a", "a", "b"), user(a), user(b)],
			[assistant("", "b"), user({ ...a, tool_use_id: "" }), user(b)],
			[calls, user(a), user(a)],
			[calls, user(a), user({ ...b, tool_use_id: "other" })],
			[user(a), user(b)],
		]) {
			assert.deepEqual(wire(messages), messages);
		}
	});
});

describe("AnthropicApi thinking replay streaming capture", () => {
	it("preserves input usage from the message_start message object", async () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();

		await api.processStreamingResponse(
			streamFromChunks([
				'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-4-7","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":25,"output_tokens":1,"cache_read_input_tokens":7,"cache_creation_input_tokens":3}}}\n\n',
				'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
				'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
				'data: {"type":"content_block_stop","index":0}\n\n',
				'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":15,"output_tokens_details":{"thinking_tokens":9}}}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]),
			{ report() {} },
			token() as any
		);

		assert.deepEqual(api.lastUsage, {
			inputTokens: 35,
			outputTokens: 15,
			reasoningTokens: 9,
			cachedTokens: 7,
			cacheWriteTokens: 3,
		});
	});

	it("retains cumulative Messages thinking usage through sparse output updates", async () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();
		await api.processStreamingResponse(
			streamFromChunks([
				'data: {"type":"message_start","message":{"usage":{"input_tokens":18,"output_tokens":1}}}\n\n',
				'data: {"type":"message_delta","delta":{},"usage":{"output_tokens_details":{"thinking_tokens":8}}}\n\n',
				'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20,"output_tokens_details":{}}}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]),
			{ report() {} },
			token() as any
		);
		assert.deepEqual(api.lastUsage, { inputTokens: 18, outputTokens: 20, reasoningTokens: 8 });
	});

	it("commits structured thinking when the streamed turn finishes with tool use", async () => {
		const { anthropic, replayStore } = loadAnthropicApi();
		const store = new replayStore.ThinkingReplayStore();
		await store.initialize(new replayStore.MemoryThinkingReplayStorage());
		const pendingTurn = store.beginTurn("mimo-v2.5-pro");
		const api = new anthropic.AnthropicApi({ thinkingReplayStore: store, pendingThinkingTurn: pendingTurn });

		await api.processStreamingResponse(
			streamFromChunks([
				'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"because "}}\n\n',
				'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"reason "}}\n\n',
				'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_1"}}\n\n',
				'data: {"type":"content_block_stop","index":0}\n\n',
				'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n\n',
				'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
				'data: {"type":"content_block_stop","index":1}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]),
			{ report() {} },
			token() as any
		);

		const entry = store.lookup("mimo-v2.5-pro", "toolu_1");
		assert.equal(entry?.reasoningContent, "because reason ");
		assert.equal(entry?.reasoningSignature, "sig_1");
	});

	it("commits redacted thinking when the streamed turn finishes with tool use", async () => {
		const { anthropic, replayStore } = loadAnthropicApi();
		const store = new replayStore.ThinkingReplayStore();
		await store.initialize(new replayStore.MemoryThinkingReplayStorage());
		const pendingTurn = store.beginTurn({
			modelId: "claude-opus-4-6",
			profileId: "claude-anthropic-adaptive-thinking",
			transport: "anthropic",
			carrier: "anthropic_thinking_block",
		});
		const api = new anthropic.AnthropicApi({ thinkingReplayStore: store, pendingThinkingTurn: pendingTurn });

		await api.processStreamingResponse(
			streamFromChunks([
				'data: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"encrypted_blob"}}\n\n',
				'data: {"type":"content_block_stop","index":0}\n\n',
				'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n\n',
				'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
				'data: {"type":"content_block_stop","index":1}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]),
			{ report() {} },
			token() as any
		);

		const entry = store.lookup({
			modelId: "claude-opus-4-6",
			callId: "toolu_1",
			profileId: "claude-anthropic-adaptive-thinking",
			carrier: "anthropic_thinking_block",
		});
		assert.equal(entry?.reasoningContent, undefined);
		assert.equal(entry?.redactedThinkingData, "encrypted_blob");
	});

	it("commits redacted thinking when tool input arrives only in the start block", async () => {
		const { anthropic, replayStore } = loadAnthropicApi();
		const store = new replayStore.ThinkingReplayStore();
		await store.initialize(new replayStore.MemoryThinkingReplayStorage());
		const pendingTurn = store.beginTurn({
			modelId: "claude-opus-4-6",
			profileId: "claude-anthropic-adaptive-thinking",
			transport: "anthropic",
			carrier: "anthropic_thinking_block",
		});
		const api = new anthropic.AnthropicApi({ thinkingReplayStore: store, pendingThinkingTurn: pendingTurn });

		await api.processStreamingResponse(
			streamFromChunks([
				'data: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"encrypted_blob"}}\n\n',
				'data: {"type":"content_block_stop","index":0}\n\n',
				'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_start_only","name":"read_file","input":{}}}\n\n',
				'data: {"type":"content_block_stop","index":1}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]),
			{ report() {} },
			token() as any
		);

		const entry = store.lookup({
			modelId: "claude-opus-4-6",
			callId: "toolu_start_only",
			profileId: "claude-anthropic-adaptive-thinking",
			carrier: "anthropic_thinking_block",
		});
		assert.equal(entry?.redactedThinkingData, "encrypted_blob");
	});

	it("commits observed Anthropic tool use when adaptive thinking emits no thinking block", async () => {
		const { anthropic, replayStore } = loadAnthropicApi();
		const store = new replayStore.ThinkingReplayStore();
		await store.initialize(new replayStore.MemoryThinkingReplayStorage());
		const pendingTurn = store.beginTurn({
			modelId: "claude-opus-4-6",
			profileId: "claude-anthropic-adaptive-thinking",
			transport: "anthropic",
			carrier: "anthropic_thinking_block",
		});
		const api = new anthropic.AnthropicApi({ thinkingReplayStore: store, pendingThinkingTurn: pendingTurn });

		await api.processStreamingResponse(
			streamFromChunks([
				'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_no_thinking","name":"read_file","input":{}}}\n\n',
				'data: {"type":"content_block_stop","index":0}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]),
			{ report() {} },
			token() as any
		);

		const entry = store.lookup({
			modelId: "claude-opus-4-6",
			callId: "toolu_no_thinking",
			profileId: "claude-anthropic-adaptive-thinking",
			carrier: "anthropic_thinking_block",
		});
		assert.equal(entry?.observedWithoutReplayPayload, true);
		assert.equal(entry?.redactedThinkingData, undefined);
		assert.equal(entry?.reasoningContent, undefined);
	});

	it("does not commit Anthropic thinking when no tool use is emitted", async () => {
		const { anthropic, replayStore } = loadAnthropicApi();
		const store = new replayStore.ThinkingReplayStore();
		await store.initialize(new replayStore.MemoryThinkingReplayStorage());
		const pendingTurn = store.beginTurn("mimo-v2.5-pro");
		const api = new anthropic.AnthropicApi({ thinkingReplayStore: store, pendingThinkingTurn: pendingTurn });

		await api.processStreamingResponse(
			streamFromChunks([
				'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"because "}}\n\n',
				'data: {"type":"content_block_stop","index":0}\n\n',
				'data: {"type":"message_stop"}\n\n',
			]),
			{ report() {} },
			token() as any
		);

		assert.equal(store.stats().entryCount, 0);
	});

	it("keeps parallel tool fragments separate until block stop and preserves exact reply text", async () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();
		const received: unknown[] = [];
		const events = [
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "read" } },
			{ type: "content_block_stop", index: 0 },
			...[1, 2].map((index) => ({
				type: "content_block_start",
				index,
				content_block: { type: "tool_use", name: "read_file", id: "id_" + index, input: {} },
			})),
			{ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"b":' } },
			{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a":1}' } },
			{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: " " } },
			{ type: "content_block_stop", index: 1 },
			{ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "2}" } },
			{ type: "content_block_stop", index: 2 },
			{ type: "message_stop" },
		];
		await api.processStreamingResponse(
			streamFromChunks(events.map((event) => "data: " + JSON.stringify(event) + "\n\n")),
			{
				report(part) {
					received.push("input" in part ? part.input : "value" in part ? part.value : undefined);
				},
			},
			token() as any
		);
		assert.deepEqual(received, ["read", { a: 1 }, { b: 2 }]);
		assert.equal(api.responseComplete, true);
	});
	it("does not treat a disconnected stream as a complete reply", async () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();
		await api.processStreamingResponse(
			streamFromChunks([
				'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"partial"}}\n\n',
			]),
			{ report() {} },
			token() as any
		);
		assert.equal(api.responseComplete, false);
	});
	it("fails clearly when input_json_delta arrives without a matching tool_use block", async () => {
		const { anthropic } = loadAnthropicApi();
		const api = new anthropic.AnthropicApi();

		await assert.rejects(
			api.processStreamingResponse(
				streamFromChunks([
					'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"because "}}\n\n',
					'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
					'data: {"type":"message_stop"}\n\n',
				]),
				{ report() {} },
				token() as any
			),
			/Anthropic stream input_json_delta without active tool_use block/
		);
	});
});

describe("Anthropic reasoning replay on stable VS Code", () => {
	const history = [{ role: "user" as const, content: "start" }];
	const events = [
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "a", signature: "s" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " b" } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "1" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "text", text: "first" } },
		{ type: "content_block_stop", index: 1 },
		{ type: "content_block_start", index: 2, content_block: { type: "redacted_thinking", data: "opaque" } },
		{ type: "content_block_stop", index: 2 },
		{ type: "content_block_start", index: 3, content_block: { type: "thinking", thinking: "" } },
		{ type: "content_block_delta", index: 3, delta: { type: "thinking_delta", thinking: "second" } },
		{ type: "content_block_delta", index: 3, delta: { type: "signature_delta", signature: "sig" } },
		{ type: "content_block_delta", index: 3, delta: { type: "signature_delta", signature: "-2" } },
		{ type: "content_block_stop", index: 3 },
		{ type: "content_block_start", index: 4, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 4, delta: { type: "text_delta", text: "last" } },
		{ type: "content_block_stop", index: 4 },
		{ type: "message_stop" },
	];
	function stream(input: readonly unknown[]) {
		return streamFromChunks(input.map((event) => "data: " + JSON.stringify(event) + "\n\n"));
	}
	async function setup(maxPendingTurnBytes?: number, replayScopeKey = "v3:" + "a".repeat(64)) {
		const { anthropic, replayStore, TextPart } = loadAnthropicApi();
		const store = new replayStore.ThinkingReplayStore({ maxPendingTurnBytes });
		const modelId = "glm-5.4";
		const profile = resolveReasoningDialectProfile({ modelId, transport: "anthropic" });
		let serialized = "[]";
		const storage: import("./thinkingReplayStore").ThinkingReplayStorage = {
			load: async () => JSON.parse(serialized),
			save: async (entries) => {
				serialized = JSON.stringify(entries);
			},
			append: async (entries) => {
				serialized = JSON.stringify([...JSON.parse(serialized), ...entries]);
			},
			clear: async () => {
				serialized = "[]";
			},
		};
		await store.initialize(storage);
		const pendingThinkingTurn = store.beginTurn({
			modelId,
			profileId: profile.id,
			transport: "anthropic",
			carrier: "anthropic_thinking_block",
			replayScopeKey,
			...anthropicReplayPrefix(history),
			captureAssistantMessages: !replayScopeKey.startsWith("unidentified:"),
		});
		const api = new anthropic.AnthropicApi({
			thinkingReplayStore: store,
			pendingThinkingTurn,
			emitThinkingParts: false,
		});
		return { api, store, storage, replayStore, modelId, profile, replayScopeKey, TextPart };
	}

	it("does not commit truncated thinking when signatures are optional", async () => {
		for (const stop_reason of ["max_tokens", "model_context_window_exceeded"]) {
			const { api, storage } = await setup();
			await api.processStreamingResponse(
				stream([
					...events.slice(0, -1),
					{ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 123 } },
					{ type: "message_stop" },
				]),
				{ report() {} },
				token()
			);
			assert.deepEqual(await storage.load(), []);
		}
	});

	it("sends one user message for three separate VS Code results after reloading signed parallel calls", async () => {
		const { api, storage, replayStore, modelId, profile, replayScopeKey, TextPart } = await setup();
		const calls = ["a", "b", "c"].map((id) => ({ type: "tool_use", id, name: "view", input: { path: id } }));
		const parts: import("vscode").LanguageModelResponsePart[] = [];
		await api.processStreamingResponse(
			stream([
				...events.slice(0, 4),
				...calls.flatMap((content_block, i) => [
					{ type: "content_block_start", index: i + 1, content_block },
					{ type: "content_block_stop", index: i + 1 },
				]),
				{ type: "message_stop" },
			]),
			{ report: (part) => parts.push(part) },
			token()
		);
		const store = new replayStore.ThinkingReplayStore();
		await store.initialize(storage);
		// Tools need not finish in the order in which the model requested them.
		const results = [
			["c", "401"],
			["a", "147"],
			["b", "282"],
		];
		const messages = api.convertMessages(
			[
				{ role: 1, name: undefined, content: [new TextPart("start")] },
				{ role: 2, name: undefined, content: parts },
				...results.map(([callId, value]) => ({
					role: 1 as const,
					name: undefined,
					content: [{ callId, content: [new TextPart(value)] }],
				})),
			],
			{ includeReasoningInRequest: false, supportParameters: "" }
		);
		const replay = applyAnthropicThinkingReplay({ modelId, profile, replayScopeKey, store, messages });
		assert.equal(replay.replayedCount, 1);
		const before = structuredClone(replay.messages);
		const body = api.prepareRequestBody({ model: modelId, messages: replay.messages }, undefined, { toolMode: 1 });
		assert.deepEqual(body.messages.slice(1), [
			{ role: "assistant", content: [{ type: "thinking", thinking: "a b", signature: "s1" }, ...calls] },
			{
				role: "user",
				content: results.map(([tool_use_id, content]) => ({ type: "tool_result", tool_use_id, content })),
			},
		]);
		assert.deepEqual(replay.messages, before);
	});

	it("restores multiple independent signed and redacted blocks after a storage reload and merged visible text", async () => {
		const { api, storage, replayStore, modelId, profile, replayScopeKey } = await setup();
		const visible: string[] = [];
		await api.processStreamingResponse(
			stream(events),
			{
				report(part) {
					visible.push((part as { value: string }).value);
				},
			},
			token() as any
		);
		assert.deepEqual(visible, ["first", "last"]);
		const restoredStore = new replayStore.ThinkingReplayStore();
		await restoredStore.initialize(storage);
		const result = applyAnthropicThinkingReplay({
			store: restoredStore,
			modelId,
			profile,
			replayScopeKey,
			messages: [...history, { role: "assistant", content: visible.join("") }, { role: "user", content: "next" }],
		});
		assert.equal(result.replayedCount, 1);
		assert.deepEqual(result.messages[1].content, [
			{ type: "thinking", thinking: "a b", signature: "s1" },
			{ type: "text", text: "first" },
			{ type: "redacted_thinking", data: "opaque" },
			{ type: "thinking", thinking: "second", signature: "sig-2" },
			{ type: "text", text: "last" },
		]);
	});

	it("replays the same signed GLM reply for both fragmented and coalesced stable-host messages", async () => {
		const { TextPart, replayStore } = loadAnthropicApi();
		await replayStore.thinkingReplayStore.initialize(new replayStore.MemoryThinkingReplayStorage());
		delete require.cache[require.resolve("./provider")];
		const { GenStudioChatModelProvider } = withVscodeMock(() => require("./provider") as typeof import("./provider"));
		// Exercise the provider's request builder without activating VS Code, model discovery or HTTP.
		const provider = Object.create(GenStudioChatModelProvider.prototype);
		provider.resetCacheComparison();
		const model = { id: "glm-5.4", maxOutputTokens: 4096 };
		const route = { transport: "anthropic", baseUrl: "https://example.invalid" };
		const sent: import("./anthropic/anthropicTypes").AnthropicRequestBody[] = [];
		provider.fireUsage = () => {};
		provider.replayStatus = new (require("./replayDiagnostics").ReplayDiagnostics)();
		provider.postJsonWithRetry = (
			_run: RequestRun,
			_url: string,
			_headers: unknown,
			body: import("./anthropic/anthropicTypes").AnthropicRequestBody
		) => {
			sent.push(body);
			return {
				body: stream([
					...events.slice(0, 5),
					{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: " " } },
					{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "last" } },
					{ type: "content_block_stop", index: 1 },
					{ type: "message_stop" },
				]),
			};
		};
		const question = { role: 1, content: [new TextPart("start"), new TextPart("step")] };
		const ask = (id: string | undefined, parts?: import("vscode").LanguageModelTextPart[]) => {
			const messages = parts
				? [question, { role: 2, content: parts }, { role: 1, content: [new TextPart("next")] }]
				: [question];
			return withVscodeMock(() =>
				provider.runAnthropicRequest(
					model,
					messages,
					{ modelOptions: { _conversationId: id }, tools: [] },
					{
						report(part: import("vscode").LanguageModelTextPart) {
							visible.push(part);
						},
					},
					token(),
					"test-only",
					model,
					provider.policyFor(model, model, route),
					new RequestRun(model.id)
				)
			);
		};
		const visible: import("vscode").LanguageModelTextPart[] = [];
		await ask("test");
		const fragments = [...visible];
		assert.deepEqual(
			fragments.map((p) => p.value),
			["first", " ", "last"]
		);
		await ask("test", fragments);
		await ask("test", [new TextPart("first last")]);
		await ask("different", fragments);
		await ask(undefined, fragments);
		const text = { type: "text", text: "first last" };
		assert.deepEqual(sent[1].messages[1].content, [{ type: "thinking", thinking: "a b", signature: "s1" }, text]);
		assert.deepEqual(sent[1].messages[1], sent[2].messages[1]);
		assert.deepEqual(sent[3].messages[1].content, [text]);
		assert.deepEqual(sent[4].messages[1].content, [text]);
		assert.equal((sent[1].messages[0].content[0] as { text: string }).text, "start\nstep");
	});

	it("binds a streamed tool-only signature to both initial and delta text even without a host session id", async () => {
		const { api, store, modelId, profile, replayScopeKey } = await setup(undefined, "unidentified:" + "b".repeat(64));
		const tool = { type: "tool_use" as const, id: "toolu_eLw1rqY4wB7FRiwk", name: "read", input: { file: "doc" } };
		await api.processStreamingResponse(
			stream([
				...events.slice(0, 5),
				{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: " part" } },
				{ type: "content_block_stop", index: 1 },
				{ type: "content_block_start", index: 2, content_block: tool },
				{ type: "content_block_stop", index: 2 },
				{ type: "message_stop" },
			]),
			{ report() {} },
			token() as any
		);
		const replay = (...parts: string[]) =>
			applyAnthropicThinkingReplay({
				store,
				modelId,
				profile,
				replayScopeKey,
				allowAssistantLookup: false,
				messages: [
					...history,
					{ role: "assistant", content: [...parts.map((text) => ({ type: "text" as const, text })), tool] },
				],
			});
		assert.equal(replay("first", " part").replayedCount, 1);
		assert.equal(replay("first part").replayedCount, 1);
		assert.equal(replay("first").replayedCount, 0);
		assert.equal(replay("other part").replayedCount, 0);
		assert.equal(replay().replayedCount, 0);
	});

	it("checks the tool name, arguments and history before restoring a signed call without a host session id", async () => {
		const { api, store, modelId, profile, replayScopeKey } = await setup(undefined, "unidentified:" + "b".repeat(64));
		const tool = {
			type: "tool_use" as const,
			id: "toolu_eLw1rqY4wB7FRiwk",
			name: "read",
			input: { file: "doc", line: 2 },
		};
		await api.processStreamingResponse(
			stream([
				...events.slice(0, 4),
				{ type: "content_block_start", index: 1, content_block: tool },
				{ type: "content_block_stop", index: 1 },
				{ type: "message_stop" },
			]),
			{ report() {} },
			token() as any
		);
		const replay = (call: typeof tool, question = "start") =>
			applyAnthropicThinkingReplay({
				modelId,
				profile,
				store,
				replayScopeKey,
				allowAssistantLookup: false,
				messages: [
					{ role: "user", content: question },
					{ role: "assistant", content: [call] },
				],
			});
		assert.equal(replay({ ...tool, input: { line: 2, file: "doc" } }).replayedCount, 1);
		assert.equal(replay({ ...tool, name: "write" }).replayedCount, 0);
		assert.equal(replay({ ...tool, input: { file: "doc", line: 3 } }).replayedCount, 0);
		assert.equal(replay(tool, "another request").replayedCount, 0);
		assert.equal(replay({ ...tool, id: "call_1" }).replayedCount, 0);
	});

	it("rejects oversized or misdirected signature deltas without interrupting visible output", async () => {
		for (const delta of [
			{ index: 0, signature: "x".repeat(1025) },
			{ index: 1, signature: "wrong-index" },
		]) {
			const { api, store } = await setup(1024);
			const chunks = [...events];
			chunks[2] = {
				type: "content_block_delta",
				index: delta.index,
				delta: { type: "signature_delta", signature: delta.signature },
			};
			const visible: string[] = [];
			await api.processStreamingResponse(
				stream(chunks),
				{
					report(part) {
						visible.push((part as { value: string }).value);
					},
				},
				token() as any
			);
			assert.deepEqual(visible, ["first", "last"]);
			assert.equal(store.stats().entryCount, 0);
			assert.equal(store.stats().pendingCount, 0);
		}
	});

	it("never commits a truncated, unclosed or cancelled response", async () => {
		for (const partial of [events.slice(0, -1), [...events.slice(0, -2), events.at(-1)]]) {
			const { api, store } = await setup();
			await api.processStreamingResponse(stream(partial), { report() {} }, token() as any);
			assert.equal(store.stats().entryCount, 0);
			assert.equal(store.stats().pendingCount, 0);
		}
		const { api, store } = await setup();
		const cancellation = { ...token(), isCancellationRequested: false };
		await assert.rejects(
			api.processStreamingResponse(
				stream(events),
				{
					report() {
						cancellation.isCancellationRequested = true;
					},
				},
				cancellation as any
			),
			/cancel/i
		);
		assert.equal(store.stats().entryCount, 0);
		assert.equal(store.stats().pendingCount, 0);
	});
});
