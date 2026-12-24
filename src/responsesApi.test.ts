import assert from "assert/strict";
import type { CancellationToken, ProvideLanguageModelChatResponseOptions } from "vscode";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { isResponsesOutput, responsesAssistant, responsesInput } from "./responses/codec";

class TextPart {
	constructor(readonly value: string) {}
}
class CallPart {
	constructor(
		readonly callId: string,
		readonly name: string,
		readonly input: unknown
	) {}
}
class Cancelled extends Error {}

function loadAdapter() {
	const module = require("module");
	const original = module._load;
	const dependencies = ["./responses/responsesApi", "./utils", "./sse"].map((id) => require.resolve(id));
	const previous = dependencies.map((id) => require.cache[id]);
	for (const id of dependencies) delete require.cache[id];
	module._load = (request: string, parent: unknown, main: boolean) =>
		request === "vscode"
			? {
					LanguageModelTextPart: TextPart,
					LanguageModelToolCallPart: CallPart,
					CancellationError: Cancelled,
					LanguageModelChatToolMode: { Auto: 1, Required: 2 },
				}
			: original(request, parent, main);
	try {
		return require("./responses/responsesApi") as typeof import("./responses/responsesApi");
	} finally {
		module._load = original;
		for (const [i, id] of dependencies.entries()) {
			delete require.cache[id];
			if (previous[i]) require.cache[id] = previous[i];
		}
	}
}

const { buildResponsesRequest, processResponsesStream } = loadAdapter();
const model = "gpt-99-example";
const thought = {
	type: "reasoning",
	id: "rs_1",
	encrypted_content: "opaque",
	summary: [{ type: "summary_text", text: "private" }],
};
const call = {
	type: "function_call",
	id: "fc_1",
	call_id: "call_1",
	name: "read",
	arguments: '{"path":"x","limit":1}',
	status: "completed",
};
const reply = {
	type: "message",
	role: "assistant",
	id: "msg_1",
	status: "completed",
	phase: "final_answer",
	content: [{ type: "output_text", text: "完成", annotations: [] }],
};
const user: OpenAIChatMessage = { role: "user", content: "Read x" };
const result: OpenAIChatMessage = { role: "tool", tool_call_id: "call_1", content: "file contents" };
const options = {
	tools: [
		{
			name: "read",
			description: "Read file",
			inputSchema: { type: "object", properties: { path: { type: "string" } } },
		},
	],
	toolMode: 1,
	modelOptions: {},
} satisfies ProvideLanguageModelChatResponseOptions;
const event = (type: string, payload: object = {}) =>
	"event: " + type + "\r\ndata: " + JSON.stringify({ type, ...payload }) + "\r\n\r\n";
const completed = (output: unknown[], extra: object = {}) =>
	event("response.completed", { response: { model: "backend", status: "completed", output, ...extra } });
const reader = (sse: string, parts: unknown[] = [], cancelled = false) => {
	const data = new TextEncoder().encode(sse);
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			// Include split Chinese characters, field names and CRLF boundaries.
			for (let i = 0; i < data.length; i += 7) controller.enqueue(data.slice(i, i + 7));
			controller.close();
		},
	});
	const token = {
		isCancellationRequested: cancelled,
		onCancellationRequested: () => ({ dispose() {} }),
	} as CancellationToken;
	return processResponsesStream(
		body,
		{ report: (part) => parts.push(part) },
		token,
		buildResponsesRequest({ model, messages: [user], options }),
		performance.now()
	);
};

describe("Responses requests", () => {
	it("uses full stateless history, independent of host state, and flat sorted tool declarations", () => {
		const tools = [...options.tools, { name: "another", description: "2" }];
		const message: OpenAIChatMessage = { role: "system", content: "Rules", cache_control: { type: "ephemeral" } };
		const request = buildResponsesRequest({
			model,
			messages: [message, user],
			options: {
				...options,
				tools,
				toolMode: 2,
				modelOptions: { previous_response_id: "stale", _conversationId: "internal", store: true },
			},
		});
		assert.deepEqual(request, {
			model,
			input: [{ role: "system", content: "Rules" }, user],
			stream: true,
			store: false,
			include: ["reasoning.encrypted_content"],
			tools: [
				{
					type: "function",
					name: "another",
					description: "2",
					parameters: { type: "object", properties: {} },
					strict: false,
				},
				{
					type: "function",
					name: "read",
					description: "Read file",
					parameters: options.tools[0].inputSchema,
					strict: false,
				},
			],
			tool_choice: "required",
		});
		assert.equal(tools[0].name, "read");
	});
	it("supports explicit limits and nested effort but does not generate unsupported parameters", () => {
		const opts = { ...options, tools: [], modelConfiguration: { maxOutputTokens: 4096, reasoningEffort: "low" } };
		const request = buildResponsesRequest({ model, messages: [user], options: opts, maxOutputTokens: 4096 });
		assert.deepEqual(request, {
			model,
			input: [user],
			stream: true,
			store: false,
			max_output_tokens: 4096,
			include: ["reasoning.encrypted_content"],
			reasoning: { effort: "low" },
		});
		assert.equal(buildResponsesRequest({ model: "other", messages: [user], options: opts }).reasoning, undefined);
		for (const id of [model, "other", "gpt-oss-example", "gpt-4-example"]) {
			assert.equal(buildResponsesRequest({ model: id, messages: [user], options }).reasoning, undefined);
			assert.equal(
				buildResponsesRequest({ model: id, messages: [user], options: { ...options, tools: [] } }).reasoning,
				undefined
			);
		}
		assert.deepEqual(
			buildResponsesRequest({
				model: "other",
				messages: [user, responsesAssistant([reply])],
				options: opts,
				maxOutputTokens: 1024,
				reasoningSupported: false,
				lookup: () => assert.fail("lookup disabled"),
			}),
			{ model: "other", input: [user, { role: "assistant", content: "完成" }], stream: true, store: false }
		);
	});
	it("translates user images and never sends local metadata to the endpoint", () => {
		assert.deepEqual(
			responsesInput([
				{
					role: "user",
					content: [
						{ type: "text", text: "Find it" },
						{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
					],
				},
			]),
			[
				{
					role: "user",
					content: [
						{ type: "input_text", text: "Find it" },
						{ type: "input_image", image_url: "data:image/png;base64,AQID", detail: "auto" },
					],
				},
			]
		);
	});
	it("replays exact output items including phases, calls, IDs and summaries for both kinds of turn", () => {
		const talk = { ...reply, id: "msg_0", phase: "commentary", content: [{ type: "output_text", text: "Reading" }] };
		const action = [thought, talk, call];
		const answer = [{ ...thought, id: "rs_2", encrypted_content: "different" }, reply];
		const messages = [user, responsesAssistant(action), result, responsesAssistant(answer), user];
		const seen: number[] = [];
		const input = responsesInput(messages, (_, i) => {
			seen.push(i);
			return i === 1 ? action : answer;
		});
		assert.deepEqual(seen, [1, 3]);
		assert.deepEqual(input, [
			user,
			...action,
			{ type: "function_call_output", call_id: "call_1", output: "file contents" },
			...answer,
			user,
		]);
	});
	it("matches equivalent host representations of tool-only content without changing any wire fields", () => {
		const emptySummary = { ...thought, summary: [] };
		const original = [emptySummary, call];
		for (const content of [undefined, "", " \n", [], [{ type: "text" as const, text: "" }]]) {
			const normalized = responsesAssistant([call]);
			const actual = responsesInput([{ ...normalized, content }], (projected) => {
				assert.equal(projected.content, undefined);
				return original;
			});
			assert.deepEqual(actual, original);
		}
		const split: OpenAIChatMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: "完" },
				{ type: "text", text: "成" },
			],
			tool_calls: [],
		};
		assert.deepEqual(
			responsesInput([split], () => [thought, reply]),
			[thought, reply]
		);
		const changed = { ...split, content: "完成 " };
		assert.deepEqual(
			responsesInput([changed], () => [thought, reply]),
			[{ role: "assistant", content: "完成 " }]
		);
	});
	it("keeps visible calls on lookup misses, never transferring legacy reasoning or non-matching opaque data", () => {
		const action = {
			...responsesAssistant([call]),
			reasoning_content: "legacy",
			reasoning_details: [{ text: "legacy" }],
		};
		const messages = [user, action, result, { role: "assistant" as const, content: "changed" }];
		const actual = responsesInput(messages, (_, i) =>
			i === 1 ? [thought, { ...call, arguments: '{"path":"another"}' }] : [thought, reply]
		);
		assert.deepEqual(actual, [
			user,
			{ type: "function_call", name: "read", arguments: call.arguments, call_id: "call_1" },
			{ type: "function_call_output", call_id: "call_1", output: "file contents" },
			{ role: "assistant", content: "changed" },
		]);
		const reordered = { ...call, arguments: '{"limit":1, "path":"x"}' };
		assert.deepEqual(
			responsesInput([action], () => [thought, reordered]),
			[thought, reordered]
		);
		assert.throws(() => responsesInput([{ role: "tool", content: "no ID" }]), /missing its call ID/);
	});
	it("rejects injected input, malformed output, duplicate call IDs and unfinished calls", () => {
		for (const value of [
			null,
			[],
			[null],
			[user],
			[{ ...reply, role: "system" }],
			[{ ...reply, content: 1 }],
			[{ ...call, arguments: "[]" }],
			[{ ...call, arguments: "not json" }],
			[{ ...call, call_id: "" }],
			[call, call],
			[{ ...call, namespace: "another" }],
			[{ ...call, status: "in_progress" }],
			[{ ...thought, encrypted_content: 77 }],
			[{ ...thought, summary: "bad" }],
		]) {
			assert.equal(isResponsesOutput(value), false);
		}
	});
});

describe("Responses SSE", () => {
	it("streams UTF-8 text exactly once, keeps encrypted data private, reports cache usage and TTFT", async () => {
		const parts: unknown[] = [];
		const response = await reader(
			event("response.created") +
				event("response.reasoning_summary_text.delta", { delta: "private" }) +
				event("response.output_text.delta", { delta: "完" }) +
				event("response.output_text.done", { text: "完成" }) +
				completed([thought, reply], {
					usage: {
						input_tokens: 100,
						input_tokens_details: { cached_tokens: 64 },
						output_tokens: 4,
						output_tokens_details: { reasoning_tokens: 2 },
					},
				}).trim(),
			parts
		);
		assert.deepEqual(parts, [new TextPart("完"), new TextPart("成")]);
		assert.deepEqual(response.output, [thought, reply]);
		assert.deepEqual(response.assistant, { role: "assistant", content: "完成" });
		assert.equal(response.model, "backend");
		assert.ok((response.usage?.ttftMs ?? -1) >= 0);
		assert.deepEqual(response.usage, {
			inputTokens: 100,
			outputTokens: 4,
			reasoningTokens: 2,
			cachedTokens: 64,
			ttftMs: response.usage?.ttftMs,
		});
	});
	it("emits parallel functions only once after validating the completed response", async () => {
		const parts: unknown[] = [];
		const second = { ...call, id: "fc_2", call_id: "call_2", arguments: '{"path":"y"}' };
		const response = await reader(
			event("response.function_call_arguments.delta", { delta: "{" }) +
				event("response.output_item.done", { item: call }) +
				completed([thought, call, second]) +
				"data: [DONE]\n\n",
			parts
		);
		assert.deepEqual(parts, [
			new CallPart("call_1", "read", { path: "x", limit: 1 }),
			new CallPart("call_2", "read", { path: "y" }),
		]);
		assert.deepEqual(response.assistant, responsesAssistant([call, second]));
		assert.equal(response.usage, undefined);
	});
	it("allows a host to omit a streamed whitespace separator before a tool call", async () => {
		const separator = { ...reply, content: [{ type: "output_text", text: "\n" }] };
		const result = await reader(
			event("response.output_text.delta", { delta: "\n" }) + completed([thought, separator, call])
		);
		assert.equal(result.assistant.content, undefined);
		assert.deepEqual(result.output, [thought, separator, call]);
		assert.deepEqual(
			responsesInput([responsesAssistant([call])], () => result.output),
			result.output
		);
		await assert.rejects(
			reader(event("response.output_text.delta", { delta: "changed" }) + completed([call])),
			/differs/
		);
	});
	it("surfaces refusals even when only the completed event provides output", async () => {
		const parts: unknown[] = [];
		const refusal = { ...reply, content: [{ type: "refusal", refusal: "Cannot help." }] };
		await reader(completed([refusal]), parts);
		assert.deepEqual(parts, [new TextPart("Cannot help.")]);
	});
	it("does not dispatch partial, malformed or unadvertised tool calls", async () => {
		const partial = event("response.output_item.done", { item: call });
		for (const end of [
			"",
			"data: [DONE]\n\n",
			event("response.failed"),
			event("response.incomplete"),
			event("error"),
			completed([call, { ...call, call_id: "b", name: "other" }]),
			completed([call, { ...call, call_id: "b", arguments: "[1]" }]),
			completed([call], { status: "failed" }),
		]) {
			const parts: unknown[] = [];
			await assert.rejects(reader(partial + end, parts), { name: "StreamParseError" });
			assert.deepEqual(parts, []);
		}
	});
	it("rejects truncation, conflicting text, hidden-only answers and malformed SSE without logging private payloads", async () => {
		const partial = event("response.output_text.delta", { delta: "partial" });
		await assert.rejects(reader(partial), /before response.completed/);
		await assert.rejects(
			reader(completed([reply]).replace("event: response.completed", "event: response.failed")),
			/Conflicting/
		);
		await assert.rejects(reader(partial + completed([reply])), /differs/);
		await assert.rejects(reader(completed([thought])), /without a visible reply/);
		for (const sse of ["data: private text\n\n", event("error", { error: { message: "private text" } })]) {
			await assert.rejects(reader(sse), (e) => e instanceof Error && !e.message.includes("private text"));
		}
		await assert.rejects(reader(completed([reply]), [], true), Cancelled);
	});
});
