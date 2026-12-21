// Synthetic Gemini streams only. Exercise the production provider and storage
// without generating a real 64K-token response or sending a request off-device.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import host from "./provider.cjs";

const text = (value) => new host.LanguageModelTextPart(value);
const prompt = { role: 1, content: [text("Read the record")] };
const fc = { functionCall: { id: "original", name: "read", args: {} }, thoughtSignature: "signature" };
const chunk = (parts, finishReason, continuationToken) => ({
	candidates: [{ content: { role: "model", parts }, finishReason, continuationToken }],
});
const counts = (promptTokenCount, candidatesTokenCount, thoughtsTokenCount, cachedContentTokenCount) => ({
	usageMetadata: { promptTokenCount, candidatesTokenCount, thoughtsTokenCount, cachedContentTokenCount },
});
const sse = (...items) => items.map((x) => "data: " + JSON.stringify(x) + "\n\n").join("");
const stop = chunk([{ text: "OK" }], "STOP");
const next = chunk([{ text: "" }], "CONTINUATION", "hop-a");

test("Gemini 4 REST continuation through the provider", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-long-"));
	t.after(() => rm(workspace, { force: true, recursive: true }));
	const settings = {
		"gemini.longDecodeMaxTokens": 131072,
		retry: { enabled: true, max_attempts: 2, interval_ms: 1 },
	};
	t.mock.method(host.workspace, "getConfiguration", (ns) => ({
		inspect: (key) => ({ globalValue: ns === "genstudio" ? settings[key] : undefined }),
	}));
	const id = "gemini-4-hydrogen";
	const posts = [],
		usage = [],
		visible = [];
	let replies = [];
	t.mock.method(globalThis, "fetch", async (url, request = {}) => {
		if ((request.method ?? "GET") === "GET")
			return Response.json({
				object: "list",
				data: [{ id, object: "model", model_type: "大语言模型", context_length: 1024000, max_output_length: 1024000 }],
			});
		posts.push({ url, headers: request.headers, body: JSON.parse(request.body) });
		const reply = replies.shift();
		assert.ok(reply, "unexpected extra POST");
		return typeof reply === "function" ? reply() : new Response(reply);
	});
	const { provider, models, token, dispose } = await host.openProvider({
		baseUrl: "http://127.0.0.1:1",
		workspace,
		key: randomBytes(32),
		apiKey: randomUUID(),
	});
	t.after(dispose);
	provider.onDidConsumeUsage((event) => usage.push(event));
	const [model] = models;
	assert.equal(model.maxOutputTokens, 131072);
	assert.equal(model.maxInputTokens, 1024000 - 131072);
	assert.equal(model.configurationSchema.properties.maxOutputTokens.maximum, 65536);
	const send = (
		responses,
		{ history = [prompt], session = randomUUID(), maxOutputTokens, cancelToken = token } = {}
	) => {
		replies = [...responses];
		posts.length = usage.length = visible.length = 0;
		return provider.provideLanguageModelChatResponse(
			model,
			history,
			{
				modelConfiguration: { maxOutputTokens },
				modelOptions: { _conversationId: session },
				tools: [{ name: "read", description: "Read a record" }],
				toolMode: host.LanguageModelChatToolMode.Auto,
			},
			{
				report(part) {
					visible.push(part);
				},
			},
			cancelToken
		);
	};
	await t.test("combines hops, preserves signed parts across turns and sums last counters per response", async () => {
		const session = randomUUID();
		const part = { text: "A", thoughtSignature: "first" };
		await send(
			[
				sse(next, counts(100, 0, 65000, 80)),
				sse(
					chunk([part]),
					counts(200, 0, 1, 100),
					chunk([{ text: "B" }], "CONTINUATION", "hop-b"),
					counts(200, 2, 2, 120)
				),
				sse(stop, counts(300, 1, 4, 150)),
			],
			{ session }
		);
		assert.equal(posts.length, 3);
		assert.equal(posts[0].body.generationConfig.maxOutputTokens, 131072);
		assert.ok(!("continuationToken" in posts[0].body));
		for (const [i, key] of ["hop-a", "hop-b"].entries())
			assert.deepEqual(posts[i + 1], { ...posts[0], body: { ...posts[0].body, continuationToken: key } });
		assert.equal(visible.map((p) => p.value).join(""), "ABOK");
		assert.equal(usage.length, 1);
		assert.equal(usage[0].inputTokens, 600);
		assert.equal(usage[0].outputTokens, 65009);
		assert.equal(usage[0].cachedTokens, 350);
		await send([sse(stop)], {
			session,
			history: [prompt, { role: 2, content: [text("ABOK")] }, { role: 1, content: [text("Continue")] }],
		});
		assert.deepEqual(posts[0].body.contents[1].parts, [part, { text: "B" }, { text: "OK" }]);
		assert.doesNotMatch(JSON.stringify(posts), /hop-a|hop-b|continuationToken/);
	});
	await t.test("does not resend partial output and issues a tool exactly once after STOP", async () => {
		await send([
			sse(chunk([fc], "CONTINUATION", "progress")),
			() => {
				assert.equal(visible.length, 0);
				return new Response(sse(chunk([], "STOP")));
			},
		]);
		assert.equal(visible.length, 1);
		assert.equal(visible[0].name, "read");
		assert.equal(posts[1].body.contents.length, 1);
	});
	await t.test("discards uncommitted output on an interrupted stream and uses only the last checkpoint", async () => {
		await send([
			sse(next),
			sse(chunk([{ text: "was " }], undefined, "checkpoint"), chunk([{ text: "discard" }, fc])),
			sse(stop),
		]);
		assert.equal(visible.map((x) => x.value).join(""), "was OK");
		assert.equal(visible.length, 2);
		assert.equal(posts.at(-1).body.continuationToken, "checkpoint");
		assert.equal(usage.length, 0);
		await send([sse(chunk([{ text: "discard" }])), sse(stop)]);
		assert.deepEqual(posts[0], posts[1]);
		assert.deepEqual(
			visible.map((x) => x.value),
			["OK"]
		);
	});
	await t.test("on a transport error counts only confirmed output and resends no discarded tool", async () => {
		const dropped =
			(...events) =>
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(sse(...events)));
						},
						pull(controller) {
							controller.error(new Error("connection closed"));
						},
					})
				);
		await send([dropped(chunk([fc]), counts(700, 20, 100, 40)), sse(stop, counts(100, 2, 3, 70))]);
		assert.deepEqual(posts[0], posts[1]);
		assert.equal(usage[0].inputTokens, 100);
		assert.equal(usage[0].outputTokens, 5);
		assert.equal(visible.length, 1);
		const checkpoint = { ...chunk([{ text: "before " }], undefined, "checkpoint"), ...counts(100, 1, 5, 80) };
		await send([dropped(checkpoint, chunk([fc]), counts(100, 200, 30, 80)), sse(stop, counts(110, 4, 5, 90))]);
		assert.deepEqual(
			visible.map((p) => p.value),
			["before ", "OK"]
		);
		assert.equal(posts[1].body.continuationToken, "checkpoint");
		assert.equal(usage[0].outputTokens, 15);
		assert.equal(usage[0].inputTokens, 210);
		assert.equal(usage[0].cachedTokens, 170);
		const run = provider.getRecentRequests().recent[0];
		assert.equal(run.attempts[0].outcome, "failed");
		assert.equal(run.attempts[0].errorCode, "NETWORK");
		assert.equal(run.attempts[1].trigger, "resume");
		assert.doesNotMatch(JSON.stringify(run), /checkpoint|discard|continuationToken/);
	});
	await t.test("cancelling a stalled continuation neither retries nor releases pending tools", async () => {
		const listeners = new Set();
		const cancelToken = {
			isCancellationRequested: false,
			onCancellationRequested(fn) {
				listeners.add(fn);
				return { dispose: () => listeners.delete(fn) };
			},
		};
		const cancel = () => {
			cancelToken.isCancellationRequested = true;
			for (const fn of listeners) fn();
		};
		const stalled = () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(sse(chunk([fc]))));
						setImmediate(cancel);
					},
				})
			);
		await assert.rejects(send([sse(next), stalled], { cancelToken }), host.CancellationError);
		assert.equal(posts.length, 2);
		assert.equal(visible.length, 0);
		assert.equal(listeners.size, 0);
	});
	await t.test("bounds retries and rejects missing, repeated, blocked or unbounded continuations", async () => {
		for (const responses of [
			[sse(chunk([fc], "CONTINUATION"))],
			[sse(next), sse(next)],
			[sse(chunk([fc], "SAFETY", "no"))],
			[sse(next), sse({ error: { code: 400 } })],
			[sse(chunk([fc])), sse(chunk([fc]))],
			Array.from({ length: 4 }, (_, i) => sse(chunk([fc], "CONTINUATION", "token" + i))),
		]) {
			await assert.rejects(send(responses), /Gemini/);
			assert.equal(posts.length, responses.length);
			assert.equal(visible.length, 0);
		}
	});
	await t.test("never exposes an echoed continuation token in a gateway error", async () => {
		await assert.rejects(send([sse(next), () => new Response("token=hop-a", { status: 400 })]), (error) => {
			assert.match(error.message, /HTTP 400/);
			assert.doesNotMatch(error.message + JSON.stringify(error), /hop-a/);
			return true;
		});
	});
	await t.test("preserves HTTP 429 backoff without exposing the continuation token", async () => {
		const throttled = () =>
			new Response("hop-a", { status: 429, statusText: "hop-a", headers: { "Retry-After": "1" } });
		settings.retry.enabled = false;
		try {
			await assert.rejects(send([sse(next), throttled]), (error) => {
				assert.equal(error.name, "RateLimitError");
				assert.equal(error.retryAfterMs, 1000);
				assert.doesNotMatch(error.message + JSON.stringify(error), /hop-a/);
				return true;
			});
			assert.equal(posts.length, 2);
		} finally {
			settings.retry.enabled = true;
		}
	});
	await t.test("does not silently raise an exhausted output budget", async () => {
		await assert.rejects(send([sse(chunk([{ text: "" }], "MAX_TOKENS", "opaque"))]), /output limit/);
		assert.equal(posts.length, 1);
		assert.equal(visible.length, 0);
	});
	await t.test("a per-model single request cap or global opt-out prevents follow-ups", async () => {
		await assert.rejects(send([sse(next)], { maxOutputTokens: 8192 }), /Gemini/);
		assert.equal(posts.length, 1);
		assert.equal(posts[0].body.generationConfig.maxOutputTokens, 8192);
		settings["gemini.longDecodeMaxTokens"] = 0;
		provider.rebuildCachedModelMetadata();
		await assert.rejects(send([sse(next)]), /Gemini/);
		assert.equal(posts.length, 1);
		assert.equal(posts[0].body.generationConfig.maxOutputTokens, 65536);
	});
});
