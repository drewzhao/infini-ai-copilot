// Run the production chat provider with a synthetic VS Code host. Both model
// discovery and all protocol requests stop at fetch, before any network I/O.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import host from "./provider.cjs";

const { User, Assistant } = host.LanguageModelChatMessageRole;
const text = (s) => new host.LanguageModelTextPart(s);
const prompt = (s = "Read the marker.") => ({ role: User, content: [text(s)] });
const marker = "private-marker-281";
const tool = {
	name: "read_marker",
	description: "Read the fixture",
	inputSchema: { type: "object", properties: { record: { type: "integer" } }, required: ["record"] },
};
const chat = "kimi-k3";
const messages = "glm-5.4";
const responses = "gpt-6.2-sol";
const gemini = "gemini-4-argon";
const routes = {
	[chat]: ["/v1/chat/completions", "synthetic 1"],
	[messages]: ["/v1/messages", "signature-1"],
	[responses]: ["/v1/responses", "private-encrypted"],
	[gemini]: ["/v1beta/models/" + gemini + ":streamGenerateContent?alt=sse", "private-signature"],
};

const event = (payload) => "data: " + JSON.stringify(payload) + "\n\n";
function stream(id, call) {
	const reply = { turn: call ? 1 : 2, tool: call, answer: marker };
	if (id === chat) return chatFixture(reply);
	if (id === messages) return messagesFixture(reply);
	if (id === gemini) {
		const part = call
			? {
					functionCall: { id: "call_marker", name: tool.name, args: { record: 281 } },
					thoughtSignature: "private-signature",
				}
			: { text: marker };
		return event({ candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }] });
	}
	const output = call
		? [
				{ type: "reasoning", encrypted_content: "private-encrypted", summary: [] },
				{ type: "function_call", call_id: "call_marker", name: tool.name, arguments: '{"record":281}' },
			]
		: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: marker }] }];
	return event({ type: "response.completed", response: { status: "completed", output } });
}

function limited(code = "rate_limit_exceeded", headers = {}) {
	return Response.json({ error: { code, message: "private-error" } }, { status: 429, headers });
}

async function setup(t, id, respond) {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-http-retry-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const posts = [];
	const retry = { enabled: true, max_attempts: 2, interval_ms: 1 };
	t.mock.method(host.workspace, "getConfiguration", (ns) => ({
		inspect: (name) => (ns === "genstudio" && name === "retry" ? { globalValue: retry } : {}),
	}));
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (init.method === "GET")
			return Response.json({ object: "list", data: [{ id, object: "model", model_type: "大语言模型" }] });
		posts.push({ url, headers: Object.fromEntries(new Headers(init.headers)), body: init.body });
		const result = respond(posts.length);
		return result instanceof Response
			? result
			: new Response(result, { headers: { "content-type": "text/event-stream" } });
	});
	const { provider, token, models, dispose } = await host.openProvider({
		baseUrl: "http://127.0.0.1:1",
		workspace,
		key: randomBytes(32),
		apiKey: "sk-private-test",
	});
	t.after(dispose);
	const chatId = randomUUID();
	const visible = [];
	async function ask(history = [prompt()], conversation = chatId) {
		visible.length = 0;
		await provider.provideLanguageModelChatResponse(
			models.find((m) => m.id === id),
			history,
			{
				modelOptions: { _conversationId: conversation, _enableThinking: true },
				tools: [tool],
				toolMode: host.LanguageModelChatToolMode.Auto,
			},
			{ report: (part) => visible.push(part) },
			token
		);
	}
	return { ask, posts, visible, recent: async () => (await provider.getRequestHistory()).recent[0] };
}

test("cancelling the retry notification stops the wait and suppresses Copilot follow-ups", async (t) => {
	// Install the missing VS Code test APIs before the provider first imports the host.
	const original = host.CancellationTokenSource;
	host.ProgressLocation = { Notification: 15 };
	host.CancellationTokenSource = class {
		change = new host.EventEmitter();
		token = { isCancellationRequested: false, onCancellationRequested: this.change.event };
		cancel() {
			this.token.isCancellationRequested = true;
			this.change.fire();
		}
		dispose() {
			this.change.dispose();
		}
	};
	t.after(() => {
		host.CancellationTokenSource = original;
		delete host.ProgressLocation;
		delete host.window.withProgress;
	});
	const notices = [];
	host.window.withProgress = (options, task) => {
		notices.push(options);
		const ui = new host.CancellationTokenSource();
		const waiting = task({}, ui.token);
		ui.cancel();
		return waiting;
	};
	const { ask, posts, recent } = await setup(t, chat, () => limited(undefined, { "retry-after": "2" }));
	await assert.rejects(ask(), host.CancellationError);
	const originalRun = await recent();
	assert.equal(originalRun.outcome, "cancelled");
	assert.deepEqual(originalRun.attempts[0].transportDecision, {
		reason: "rate_limit",
		action: "cancelled",
		delayMs: 2000,
		source: "retry-after",
	});
	for (let i = 0; i < 5; i++) await assert.rejects(ask());
	assert.equal((await recent()).id, originalRun.id);
	assert.equal(posts.length, 1);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].location, host.ProgressLocation.Notification);
	assert.equal(notices[0].cancellable, true);
	assert.match(notices[0].title, /2s.*2\/2/);
});

for (const [id, [path, reasoning]] of Object.entries(routes)) {
	test(id + " retries the same tool result and reasoning exactly once after a 429", async (t) => {
		const first = "00-11111111111111111111111111111111-1111111111111111-01";
		const last = "00-22222222222222222222222222222222-2222222222222222-01";
		const { ask, visible, posts, recent } = await setup(t, id, (n) => {
			if (n === 1) return stream(id, true);
			if (n === 2) return limited(undefined, { traceresponse: first, "retry-after-ms": "2", "retry-after": "20" });
			return new Response(stream(id, false), { headers: { "content-type": "text/event-stream", traceresponse: last } });
		});

		await ask();
		const calls = visible.filter((part) => part instanceof host.LanguageModelToolCallPart);
		assert.equal(calls.length, 1);
		const result = new host.LanguageModelToolResultPart(calls[0].callId, [text(marker)]);
		await ask([prompt(), { role: Assistant, content: calls }, { role: User, content: [result] }]);
		assert.equal(posts.length, 3);
		assert.ok(posts[1].url.endsWith(path));
		assert.match(posts[1].headers["session-id"], /^[a-f0-9]{32}$/);
		assert.ok(posts[1].body.includes(reasoning), "missing tool reasoning");
		assert.equal(posts[1].body.split(marker).length, 2);
		assert.deepEqual(posts[2], posts[1]);
		assert.deepEqual(visible, [text(marker)]);

		const request = await recent();
		assert.equal(request.outcome, "completed");
		assert.deepEqual(
			request.attempts.map((a) => [a.httpStatus, a.trigger, a.outcome, a.trace]),
			[
				[429, "initial", "failed", "traceresponse=" + first],
				[200, "transport_retry", "completed", "traceresponse=" + last],
			]
		);
		assert.deepEqual(request.attempts[0].transportDecision, {
			reason: "rate_limit",
			action: "retry",
			delayMs: 2,
			source: "retry-after-ms",
		});
		assert.doesNotMatch(JSON.stringify(request), /private-|synthetic 1|signature-1/);
	});
}

for (const [reason, error] of [
	["quota", { code: "insufficient_quota", message: "Try again in 1 minute" }],
	["rate_limit", { type: "rate_limit_exceeded", message: "Quota exceeded" }],
	["rate_limit", { message: "Quota exceeded, resets in one minute" }],
	["rate_limit", { message: "Usage limit reached, try again in 1 minute" }],
	["quota", { code: "usage-limit-exceeded", message: "Request rejected" }],
	["quota", { message: "Credit balance is too low" }],
	["quota", { message: "Insufficient funds" }],
]) {
	test("429 " + (error.code ?? error.type ?? error.message) + " is classified as " + reason, async (t) => {
		const { ask, posts, recent } = await setup(t, chat, (n) => {
			if (n > 1) return stream(chat, false);
			return Response.json(
				{ error: { ...error, message: error.message + " (private-error)" } },
				{ status: 429, headers: { "retry-after-ms": "2" } }
			);
		});
		const retry = reason === "rate_limit";
		if (retry) await ask();
		else await assert.rejects(ask());
		assert.equal(posts.length, retry ? 2 : 1);
		const request = await recent();
		assert.equal(request.outcome, retry ? "completed" : "failed");
		assert.deepEqual(
			request.attempts.map((a) => a.httpStatus),
			retry ? [429, 200] : [429]
		);
		assert.deepEqual(
			request.attempts[0].transportDecision,
			retry ? { reason, action: "retry", delayMs: 2, source: "retry-after-ms" } : { reason, action: "stop" }
		);
		assert.doesNotMatch(JSON.stringify(request), /private-|insufficient_quota|rate_limit_exceeded|usage-limit-exceeded/);
	});
}

for (const [action, reason, reply] of [
	["stop", "quota", () => limited("insufficient_quota")],
	["delay_too_long", "rate_limit", () => limited(undefined, { "retry-after": "11" })],
]) {
	test("429 " + reason + " stops without a second request (" + action + ")", async (t) => {
		const { ask, posts, recent } = await setup(t, chat, reply);
		await assert.rejects(ask());
		assert.equal(posts.length, 1);
		const { attempts, outcome } = await recent();
		assert.equal(outcome, "failed");
		assert.equal(attempts[0].transportDecision.reason, reason);
		assert.equal(attempts[0].transportDecision.action, action);
	});
}

test("Copilot's five repeated callbacks for the same failure do not restart the retry budget", async (t) => {
	const { ask, posts, recent } = await setup(t, chat, () => limited());
	await assert.rejects(ask());
	assert.equal(posts.length, 2);
	assert.equal((await recent()).attempts.at(-1).transportDecision.action, "exhausted");
	// While the original failure is still remembered, unrelated requests must proceed.
	await assert.rejects(ask([prompt()], randomUUID()));
	assert.equal(posts.length, 4);
	await assert.rejects(ask([prompt("Read the next marker.")]));
	assert.equal(posts.length, 6);
	for (let i = 0; i < 5; i++) await assert.rejects(ask());
	assert.equal(posts.length, 6);
	// After the outer retry sequence, the user can press Retry immediately.
	await assert.rejects(ask());
	assert.equal(posts.length, 8);
});

test("an interrupted HTTP 200 after visible output must not resend the prompt", async (t) => {
	const { ask, posts, visible, recent } = await setup(t, responses, () =>
		event({ type: "response.output_text.delta", delta: "partial" })
	);
	await assert.rejects(ask());
	assert.deepEqual(visible, [text("partial")]);
	assert.equal(posts.length, 1);
	const request = await recent();
	assert.equal(request.errorCode, "STREAM_INCOMPLETE");
	assert.equal(request.attempts.length, 1);
});
