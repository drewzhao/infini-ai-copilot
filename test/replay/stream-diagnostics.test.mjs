import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import host from "./provider.cjs";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { messagesFixture } from "./fixtures/messages/index.mjs";

const privateText = "sensitive-fixture-XYZ";
const trace = "00-11111111111111111111111111111111-2222222222222222-01";
const chat = "kimi-k3";
const messages = "glm-5.4";
const responses = "gpt-6.2-sol";
const routes = { [chat]: "chat/completions", [messages]: "messages", [responses]: "responses" };
const event = (payload) => "data: " + JSON.stringify(payload) + "\n\n";
const reply = { turn: 1, answer: privateText };

function success(id) {
	if (id === messages) return messagesFixture(reply);
	if (id === chat) return chatFixture(reply);
	return event({
		type: "response.completed",
		response: {
			status: "completed",
			usage: { input_tokens: 22, output_tokens: 7 },
			output: [
				{ type: "reasoning", encrypted_content: privateText, summary: [{ type: "summary_text", text: privateText }] },
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: privateText }] },
			],
		},
	});
}

// Mock the HTTP boundary only. Discovery, retry, parsers, streaming progress
// and diagnostics all run through the normal extension provider entrypoint.
async function setup(t, onRequest) {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-stream-diag-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	t.mock.method(host.workspace, "getConfiguration", () => ({
		get: (_, fallback) => fallback,
		inspect: (name) => (name === "retry" ? { globalValue: { enabled: true, max_attempts: 2, interval_ms: 1 } } : {}),
	}));
	const models = Object.keys(routes).map((id) => ({ id, object: "model", model_type: "大语言模型" }));
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (init.method === "GET") return Response.json({ object: "list", data: models });
		const { model } = JSON.parse(init.body);
		assert.ok(url.endsWith("/v1/" + routes[model]));
		const response = onRequest(model);
		if (response instanceof Response) return response;
		return new Response(response, {
			headers: { "content-type": "text/event-stream", traceresponse: trace, "x-request-id": privateText },
		});
	});
	const session = await host.openProvider({
		workspace,
		key: randomBytes(32),
		apiKey: "sk-" + privateText,
		baseUrl: "http://127.0.0.1:1",
	});
	t.after(() => session.dispose());

	async function ask(id, onPart) {
		const answer = [];
		await session.provider.provideLanguageModelChatResponse(
			session.models.find((m) => m.id === id),
			[{ role: 1, content: [new host.LanguageModelTextPart("prompt-" + privateText)] }],
			{ modelOptions: { _conversationId: "session-" + privateText }, tools: [], toolMode: 1 },
			{
				report(part) {
					onPart?.(part);
					if (part instanceof host.LanguageModelTextPart) answer.push(part.value);
				},
			},
			session.token
		);
		return answer.join("");
	}
	async function history() {
		const diagnostics = await session.provider.getDiagnostics(session.token);
		assert.doesNotMatch(JSON.stringify(diagnostics), /sensitive-fixture|synthetic |signature-1|redacted-1/);
		return diagnostics.requests;
	}
	return { ask, history };
}

test("concurrent Chat, Messages and Responses keep separate wire and delivery records", async (t) => {
	const { ask, history } = await setup(t, success);
	const answers = await Promise.all(Object.keys(routes).map((id) => ask(id)));
	assert.deepEqual(answers, [privateText, privateText, privateText]);
	const { recent, failures } = await history();
	assert.equal(recent.length, 3);
	assert.equal(failures.length, 0);
	assert.equal(new Set(recent.map((r) => r.id)).size, 3);
	for (const request of recent) {
		assert.equal(request.outcome, "completed");
		assert.equal(request.delivery.textBytes, Buffer.byteLength(privateText));
		assert.equal(request.attempts.length, 1);
		const [attempt] = request.attempts;
		assert.equal(attempt.httpStatus, 200);
		assert.equal(attempt.trace, "traceresponse=" + trace);
		const { stream } = attempt;
		assert.equal(stream.textBytes, request.delivery.textBytes);
		assert.ok(stream.thoughtBytes > 0);
		switch (request.model) {
			case chat:
				assert.equal(request.protocol, "openai");
				assert.equal(stream.reasoningContent, true);
				assert.equal(stream.done, true);
				break;
			case messages:
				assert.equal(request.protocol, "anthropic");
				assert.equal(stream.signature, true);
				assert.equal(stream.terminal, "message_stop");
				break;
			case responses:
				assert.equal(request.protocol, "responses");
				assert.equal(stream.encryptedContent && stream.summary, true);
				assert.equal(stream.terminal, "response.completed");
				break;
			default:
				assert.fail("Unexpected model");
		}
	}
});

test("malformed Chat, Messages provider error, and missing response.completed preserve distinct failure evidence", async (t) => {
	const { ask, history } = await setup(t, (id) => {
		if (id === chat) return "data: {" + privateText + "\n\n";
		if (id === messages)
			return (
				event({ type: "message_start", message: { usage: { input_tokens: 15 } } }) +
				event({ type: "error", error: { type: privateText, message: privateText } })
			);
		return event({ type: "response.output_text.delta", delta: privateText }) + "data: [DONE]";
	});
	for (const [id, code] of [
		[chat, "INVALID_SSE"],
		[messages, "PROVIDER_ERROR"],
		[responses, "STREAM_INCOMPLETE"],
	]) {
		await assert.rejects(ask(id));
		const { recent, failures } = await history();
		const record = recent[0];
		assert.equal(record.id, failures[0].id);
		assert.equal(record.outcome, "failed");
		assert.equal(record.errorCode, code);
		assert.equal(record.attempts.length, 1);
		const [attempt] = record.attempts;
		assert.equal(attempt.httpStatus, 200);
		assert.equal(attempt.errorCode, code);
		if (id === chat) assert.equal(attempt.stream.malformed, 1);
		if (id === messages) {
			assert.equal(attempt.stream.terminal, "error");
			assert.equal(record.usage.failed.inputTokens, 15);
			assert.equal(record.usage.failed.missingOutput, 1);
		}
		if (id === responses) {
			assert.equal(attempt.stream.done, true);
			assert.equal(attempt.stream.terminal, undefined);
			assert.equal(record.delivery.textBytes, Buffer.byteLength(privateText));
		}
	}
});

test("a successful HTTP 429 retry retains both attempts and counts usage only where available", async (t) => {
	let posts = 0;
	const initialTrace = "00-33333333333333333333333333333333-4444444444444444-01";
	const { ask, history } = await setup(t, (id) =>
		++posts === 1
			? new Response(privateText, { status: 429, headers: { "retry-after": "0", traceresponse: initialTrace } })
			: success(id)
	);
	assert.equal(await ask(responses), privateText);
	const {
		recent: [request],
		failures,
	} = await history();
	assert.equal(posts, 2);
	assert.equal(request.outcome, "completed");
	assert.equal(failures.length, 0);
	assert.deepEqual(
		request.attempts.map((a) => [a.httpStatus, a.trigger, a.outcome, a.trace]),
		[
			[429, "initial", "failed", "traceresponse=" + initialTrace],
			[200, "transport_retry", "completed", "traceresponse=" + trace],
		]
	);
	assert.equal(request.attempts[0].errorCode, "HTTP");
	assert.equal(request.attempts[0].stream, undefined);
	assert.deepEqual(request.usage.failed, {
		requests: 1,
		inputTokens: 0,
		outputTokens: 0,
		missingInput: 1,
		missingOutput: 1,
	});
	assert.deepEqual(request.usage.retries, {
		requests: 1,
		inputTokens: 22,
		outputTokens: 7,
		missingInput: 0,
		missingOutput: 0,
	});
	assert.deepEqual(request.usage.all, {
		requests: 2,
		inputTokens: 22,
		outputTokens: 7,
		missingInput: 1,
		missingOutput: 1,
	});
});

test("only visible output with a final count at the limit sends usage, while the turn stays incomplete", async (t) => {
	let current;
	const { ask, history } = await setup(t, () => current);
	const partialChat =
		event({ choices: [{ delta: { content: privateText } }], usage: { prompt_tokens: 42, completion_tokens: 1 } }) +
		event({ choices: [{ delta: {}, finish_reason: "length" }] });
	const done = "data: [DONE]\n\n";
	const partialMessages = messagesFixture({
		...reply,
		usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 12, output_tokens: 1 },
	}).split("event: message_delta")[0];
	const limit = (usage) => event({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage });
	const stop = event({ type: "message_stop" });
	const partialResponse = event({ type: "response.output_text.delta", delta: privateText });
	const incomplete = (reason, output = []) =>
		event({
			type: "response.incomplete",
			response: {
				status: "incomplete",
				incomplete_details: { reason },
				output,
				usage: { input_tokens: 42, output_tokens: 32768 },
			},
		});
	const usage = { prompt_tokens: 42, completion_tokens: 32768 };
	const total = { ...usage, total_tokens: 32810 };
	for (const [id, body, expected, failed] of [
		[chat, partialChat + event({ choices: [], usage }) + done, [total]],
		[
			messages,
			partialMessages + limit({ output_tokens: 32768 }) + stop,
			[{ ...total, prompt_tokens_details: { cached_tokens: 20 } }],
		],
		[responses, partialResponse + incomplete("max_output_tokens"), [total]],
		// Earlier counters can be stale. Don't pass them to the host or count an interrupted stream.
		[chat, partialChat + done, []],
		[messages, partialMessages + limit() + stop, []],
		[messages, partialMessages + limit({ output_tokens: 32768 }), []],
		[responses, partialResponse + incomplete("content_filter"), [], true],
		[responses, partialResponse + incomplete("max_output_tokens", [{ type: "function_call" }]), [], true],
	]) {
		current = body;
		const parts = [];
		const result = ask(id, (part) => {
			if (part instanceof host.LanguageModelDataPart && part.mimeType === "usage")
				parts.push(JSON.parse(Buffer.from(part.data).toString()));
		});
		if (failed) await assert.rejects(result);
		else assert.equal(await result, privateText);
		assert.deepEqual(parts, expected, id);
		const {
			recent: [record],
			failures,
		} = await history();
		assert.equal(record.outcome, failed ? "failed" : "incomplete");
		if (!failed) assert.equal(record.errorCode, "OUTPUT_LIMIT");
		assert.equal(record.id, failures[0].id);
	}
});

test("a Chat fallback cannot turn hidden or blank output into a measured partial reply", async (t) => {
	let current;
	const { ask, history } = await setup(t, () => current);
	const usage = { prompt_tokens: 42, completion_tokens: 19 };
	const hidden = ["<thi", "nk>" + privateText + "</thin", "k>"];
	for (const [name, chunks, finish_reason, expected, measured] of [
		["split XML", hidden, "length", /hidden reasoning/, false],
		["unfinished XML", ["<think>" + privateText], "length", /hidden reasoning/, false],
		["whitespace", [" \t", "\n"], "length", /without returning a final answer/, false],
		["partial answer", [...hidden, "answer"], "length", /^answer$/, true],
		["completed fallback", hidden, "stop", /hidden reasoning/, true],
	]) {
		await t.test(name, async () => {
			current =
				chunks.map((content) => event({ choices: [{ delta: { content } }] })).join("") +
				event({ choices: [{ delta: {}, finish_reason }], usage }) +
				"data: [DONE]\n\n";
			const parts = [];
			const answer = await ask(chat, (part) => {
				if (part.mimeType === "usage") parts.push(JSON.parse(Buffer.from(part.data).toString()));
			});
			assert.match(answer, expected);
			assert.ok(!answer.includes(privateText));
			const record = (await history()).recent[0];
			assert.equal(record.delivery.noVisibleModelText, measured ? undefined : true);
			assert.equal(record.outcome, finish_reason === "length" ? "incomplete" : "completed");
			assert.equal(record.usage.all.outputTokens, usage.completion_tokens);
			assert.deepEqual(parts, measured ? [{ ...usage, total_tokens: 61 }] : []);
		});
	}
});

test("visible partial text does not hide Chat output limits or a missing message_stop", async (t) => {
	const { ask, history } = await setup(t, (id) => {
		if (id === chat)
			return event({ choices: [{ delta: { content: privateText }, finish_reason: "length" }] }) + "data: [DONE]\n\n";
		return messagesFixture(reply).split("event: message_stop")[0];
	});
	for (const [id, expected] of [
		[chat, "OUTPUT_LIMIT"],
		[messages, "STREAM_INCOMPLETE"],
	]) {
		assert.equal(await ask(id), privateText);
		const {
			recent: [request],
			failures,
		} = await history();
		assert.equal(request.id, failures[0].id);
		assert.equal(request.outcome, "incomplete");
		assert.equal(request.errorCode, expected);
		assert.equal(request.attempts[0].outcome, "incomplete");
		assert.equal(request.delivery.textBytes, Buffer.byteLength(privateText));
	}
});

test("an uncertain host handoff is not retried or counted as delivered", async (t) => {
	let deliveries = 0;
	const { ask, history } = await setup(t, success);
	await assert.rejects(
		ask(responses, () => {
			deliveries++;
			throw Error(privateText);
		})
	);
	const {
		recent: [request],
	} = await history();
	assert.equal(deliveries, 1);
	assert.equal(request.attempts.length, 1);
	assert.equal(request.errorCode, "DELIVERY_UNCERTAIN");
	assert.equal(request.delivery.uncertain, true);
	assert.equal(request.delivery.textBytes, 0);
	assert.equal(request.attempts[0].stream.textBytes, Buffer.byteLength(privateText));
});

test("Messages marks a token limit even when message_stop is present", async (t) => {
	const { ask, history } = await setup(t, () => messagesFixture(reply).replace("end_turn", "max_tokens"));
	await ask(messages);
	const record = (await history()).recent[0];
	assert.equal(record.outcome, "incomplete");
	assert.equal(record.errorCode, "OUTPUT_LIMIT");
	assert.equal(record.attempts[0].stream.terminal, "message_stop");
});
