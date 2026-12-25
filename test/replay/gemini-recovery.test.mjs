// Local provider, real HTTP/SSE parsing, fully mocked network. Only the second,
// valid response may supply tools or signed parts to the next turn.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import host from "./provider.cjs";

const prompt = { role: 1, content: [new host.LanguageModelTextPart("Read the fixture")] };
const preamble = { text: "Reading now." };
const missing = { functionCall: { id: "discard-me", name: "read", args: { index: 0 } } };
const fresh = {
	functionCall: { id: "keep-me", name: "read", args: { index: 1 } },
	thoughtSignature: "fresh-signature",
};
const parallel = { functionCall: { id: "sibling", name: "read", args: { index: 2 } } };
const event = (parts, finishReason) =>
	"data: " +
	JSON.stringify({
		candidates: [{ content: { role: "model", parts }, finishReason }],
		usageMetadata: { promptTokenCount: 13, candidatesTokenCount: 7, thoughtsTokenCount: 2 },
	}) +
	"\n\n";
const stop = (...parts) => event(parts, "STOP");

test("Gemini provider recovery and delivery safety", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-recovery-"));
	t.after(() => rm(workspace, { force: true, recursive: true }));
	let settings = {};
	t.mock.method(host.workspace, "getConfiguration", (ns) => ({
		inspect: (key) =>
			ns === "genstudio" ? { globalValue: settings[key], workspaceValue: settings.workspace?.[key] } : undefined,
	}));
	const id = "gemini-4-argon";
	const posts = [],
		visible = [],
		usageParts = [];
	let replies;
	t.mock.method(globalThis, "fetch", async (_url, request = {}) => {
		if ((request.method ?? "GET") === "GET")
			return Response.json({
				object: "list",
				data: [{ id, object: "model", model_type: "大语言模型", context_length: 1048576, max_output_length: 65536 }],
			});
		posts.push(JSON.parse(request.body));
		const reply = replies.shift();
		assert.ok(reply, "unexpected additional request");
		return typeof reply === "function"
			? reply()
			: new Response(reply, {
					headers: { "content-type": "text/event-stream", "x-request-id": String(posts.length).padStart(18, "0") },
				});
	});
	const providerOptions = {
		baseUrl: "http://127.0.0.1:1",
		workspace,
		key: randomBytes(32),
		apiKey: randomUUID(),
	};
	const current = await host.openProvider(providerOptions);
	const { provider, token, dispose } = current;
	t.after(dispose);
	const send = (
		responses,
		{
			instance = current,
			configuration,
			messages = [prompt],
			session = randomUUID(),
			bridge = false,
			cancelToken = token,
			report,
			tools = [{ name: "read", description: "Read the fixture" }],
		} = {}
	) => {
		posts.length = visible.length = usageParts.length = 0;
		replies = [...responses];
		settings = { retry: { enabled: true, max_attempts: 3, interval_ms: 1 }, ...configuration };
		return instance.provider.provideLanguageModelChatResponse(
			instance.models[0],
			messages,
			{
				modelOptions: { _conversationId: session, ...(bridge && { _enableThinking: true }) },
				tools,
				toolMode: host.LanguageModelChatToolMode.Auto,
			},
			{
				report(part) {
					if (part instanceof host.LanguageModelDataPart && part.mimeType === "usage") usageParts.push(part);
					else visible.push(part);
					report?.(part);
				},
			},
			cancelToken
		);
	};
	const recent = async () => (await provider.getDiagnostics(token)).requests.recent[0];
	const match = { "gemini.signatureRetry": "matchPrefix" };

	await t.test("MAX_TOKENS reports measured output including thoughts without completing the turn", async () => {
		await send([event([{ text: "Cut short" }], "MAX_TOKENS")]);
		const run = await recent();
		assert.equal(run.outcome, "incomplete");
		assert.equal(run.errorCode, "OUTPUT_LIMIT");
		assert.deepEqual(
			usageParts.map((p) => JSON.parse(Buffer.from(p.data).toString())),
			[{ prompt_tokens: 13, completion_tokens: 9, total_tokens: 22, completion_tokens_details: { reasoning_tokens: 2 } }]
		);
	});

	await t.test("HTTP 400 on an empty signed text part", async (t) => {
		const first = { text: "First", thoughtSignature: "signed-visible" };
		const second = { text: "Second" };
		const firstTurn = [first, { text: "", thoughtSignature: "signed-first" }];
		const secondTurn = [second, { text: "", thoughtSignature: "signed-second" }];
		const history = (post) => post.contents.filter((m) => m.role === "model").map((m) => m.parts);
		const rejectSecond = () => new Response("contents[3].parts[1].data: required oneof field", { status: 400 });
		const seed = async () => {
			const session = randomUUID();
			const messages = [prompt];
			for (const parts of [firstTurn, secondTurn]) {
				await send([stop(...parts)], { session, messages });
				messages.push({ role: 2, content: [...visible] }, prompt);
			}
			return { session, messages };
		};

		await t.test("only the rejected part stays out of later requests in this provider and chat", async (t) => {
			const chat = await seed();
			await send([rejectSecond, stop(fresh)], chat);
			assert.equal(posts.length, 2);
			const [initial, retry] = posts;
			assert.deepEqual(history(initial), [firstTurn, secondTurn]);
			assert.deepEqual(history(retry), [[first], [second]]);
			const recovered = await recent();
			assert.equal(recovered.attempts[1].trigger, "empty_text_retry");
			assert.equal(recovered.replay.omittedEmptySignatures, 2);

			const result = new host.LanguageModelToolResultPart(visible[0].callId, [
				new host.LanguageModelTextPart("result"),
			]);
			chat.messages.push({ role: 2, content: [...visible] }, { role: 1, content: [result] });
			const answer = [{ text: "Done" }, { text: "", thoughtSignature: "signed-new" }];
			await send([stop(...answer)], chat);
			assert.equal(posts.length, 1);
			assert.deepEqual(history(posts[0]), [firstTurn, [second], [fresh]]);
			const followup = await recent();
			assert.equal(followup.replay.skippedRejectedSignatures, 1);
			assert.deepEqual(followup.replay.ordinary, { eligible: 2, included: 1 });
			assert.equal(followup.replay.coverage, "partial");
			assert.doesNotMatch(JSON.stringify(followup), /signed-first|signed-second|signed-visible|fresh-signature/);
			chat.messages.push({ role: 2, content: [...visible] }, prompt);

			const other = await seed();
			await send([stop({ text: "Other chat" })], other);
			assert.deepEqual(posts, [initial]);

			// A different rejection in this chat gets its own retry, independently of the prior skip.
			const rejectFirst = () => new Response("contents[1].parts[1].data: required oneof field", { status: 400 });
			const next = { text: "Continue" };
			await send([rejectFirst, stop(next)], chat);
			assert.equal(posts.length, 2);
			assert.deepEqual(history(posts[0]), [firstTurn, [second], [fresh], answer]);
			assert.deepEqual(history(posts[1]), [[first], [second], [fresh], [answer[0]]]);
			const retried = await recent();
			assert.equal(retried.replay.skippedRejectedSignatures, 1);
			assert.equal(retried.replay.omittedEmptySignatures, 2);
			chat.messages.push({ role: 2, content: [...visible] }, prompt);
			await send([stop({ text: "End" })], chat);
			assert.equal(posts.length, 1);
			assert.deepEqual(history(posts[0]), [[first], [second], [fresh], answer, [next]]);
			assert.equal((await recent()).replay.skippedRejectedSignatures, 2);

			// Reopen the same encrypted history and account with a new provider in this process.
			const instance = await host.openProvider(providerOptions);
			t.after(instance.dispose);
			await send([stop({ text: "End" })], { ...chat, instance });
			assert.deepEqual(history(posts[0]), [firstTurn, secondTurn, [fresh], answer, [next]]);
		});

		await t.test("disabling retries after recovery sends all signatures and stops on the first rejection", async () => {
			const chat = await seed();
			await send([rejectSecond, stop({ text: "Recovered" })], chat);
			chat.messages.push({ role: 2, content: [...visible] }, prompt);
			for (const retry of [{ enabled: false }, { enabled: true, max_attempts: 1 }]) {
				await assert.rejects(send([rejectSecond], { ...chat, configuration: { retry } }), /HTTP 400/);
				assert.equal(posts.length, 1);
				assert.deepEqual(history(posts[0]), [firstTurn, secondTurn, [{ text: "Recovered" }]]);
				assert.equal((await recent()).replay.skippedRejectedSignatures, undefined);
			}
		});

		await t.test("a failed, truncated or cancelled retry does not suppress the signature", async () => {
			for (const failure of ["failed", "incomplete", "cancelled"]) {
				const chat = await seed();
				if (failure === "failed") {
					await assert.rejects(send([rejectSecond, rejectSecond], chat), /HTTP 400/);
				} else if (failure === "incomplete") {
					await send([rejectSecond, event([{ text: "Cut short" }], "MAX_TOKENS")], chat);
				} else {
					const cancelToken = { ...token };
					const report = () => {
						cancelToken.isCancellationRequested = true;
					};
					await assert.rejects(
						send([rejectSecond, stop({ text: "Cancel now" })], { ...chat, cancelToken, report }),
						host.CancellationError
					);
				}
				assert.equal(posts.length, 2);
				assert.equal((await recent()).outcome, failure);
				const [initial] = posts;
				assert.deepEqual(history(initial), [firstTurn, secondTurn]);
				await send([stop({ text: "Try again" })], chat);
				assert.deepEqual(posts, [initial]);
			}
		});
	});

	await t.test(
		"retries once before output, submits only validated calls and replays their original signatures",
		async () => {
			const session = randomUUID();
			await send([stop(missing), stop(fresh, parallel)], { session });
			assert.equal(posts.length, 2);
			assert.deepEqual(posts[1], posts[0]);
			assert.deepEqual(
				visible.map((p) => p.input),
				[{ index: 1 }, { index: 2 }]
			);
			const run = await recent();
			assert.equal(run.outcome, "completed");
			assert.equal(run.delivery.toolsSubmitted, 2);
			assert.equal(run.attempts[0].errorCode, "GEMINI_SIGNATURE_MISSING");
			assert.equal(run.attempts[0].retryDecision, "retry");
			assert.equal(run.attempts[1].trigger, "signature_retry");
			assert.equal(run.attempts[1].stream.firstCallSignature, "present");
			assert.equal(run.attempts[0].trace, "x-request-id=000000000000000001");
			assert.equal(run.attempts[1].trace, "x-request-id=000000000000000002");
			// Billing includes the failed attempt. The host receives the successful prompt exactly once.
			assert.deepEqual(
				usageParts.map((p) => JSON.parse(Buffer.from(p.data).toString())),
				[{ prompt_tokens: 13, completion_tokens: 9, total_tokens: 22, completion_tokens_details: { reasoning_tokens: 2 } }]
			);
			assert.equal(run.delivery.otherParts, 0);
			assert.equal(run.usage.failed.inputTokens, 13);
			assert.equal(run.usage.retries.inputTokens, 13);
			assert.doesNotMatch(JSON.stringify(run), /discard-me|keep-me|fresh-signature/);
			const messages = [
				prompt,
				{ role: 2, content: [...visible] },
				{
					role: 1,
					content: visible.map(
						(p) => new host.LanguageModelToolResultPart(p.callId, [new host.LanguageModelTextPart("result")])
					),
				},
			];
			await send([stop({ text: "done" })], { session, messages });
			assert.deepEqual(posts[0].contents[1].parts, [fresh, parallel]);
			assert.deepEqual(
				posts[0].contents[2].parts.map((p) => p.functionResponse.id),
				["keep-me", "sibling"]
			);
			assert.doesNotMatch(JSON.stringify(posts[0]), /discard-me/);
		}
	);

	await t.test("reports a signature elsewhere without copying it onto the first function", async () => {
		const empty = { text: "", thoughtSignature: "wrong-position" };
		await send([stop(empty, missing), stop(fresh)]);
		assert.equal(posts.length, 2);
		assert.deepEqual(
			visible.map((p) => p.input),
			[{ index: 1 }]
		);
		const first = (await recent()).attempts[0];
		assert.equal(first.errorCode, "GEMINI_SIGNATURE_ON_OTHER_PART");
		assert.equal(first.stream.signatureElsewhere, true);
		assert.deepEqual(first.stream.firstOtherSignature, { event: 0, part: 0 });
		assert.deepEqual(first.stream.firstCall, { event: 0, part: 1 });
	});

	await t.test("stops after default visible output, truncation, invalid signature or unavailable budget", async () => {
		for (const [payload, options] of [
			[stop(preamble, missing)],
			[stop(preamble, missing), { configuration: { workspace: { ...match, "gemini.toolBufferMs": 1000 } } }],
			[stop({ text: "x".repeat(4097) }, missing), { configuration: match }],
			[event([missing])],
			[event([missing], "MAX_TOKENS")],
			[stop({ ...missing, thoughtSignature: " " })],
			[stop(missing), { configuration: { "gemini.signatureRetry": "off" } }],
			[stop(missing), { configuration: { retry: { enabled: false } } }],
			[stop(missing), { configuration: { retry: { enabled: true, max_attempts: 1 } } }],
			[stop(missing), { tools: [] }],
		]) {
			await assert.rejects(send([payload, stop(fresh)], options));
			assert.equal(posts.length, 1);
			assert.ok(!visible.some((p) => p instanceof host.LanguageModelToolCallPart));
			const run = await recent();
			assert.equal(run.delivery.toolsAttempted, 0);
			assert.equal(run.outcome, "failed");
		}
	});

	await t.test("missing history tells both Copilot and the user to check completed tools before restarting", async (t) => {
		const warning = t.mock.method(host.window, "showWarningMessage");
		const messages = [
			prompt,
			{ role: 2, content: [new host.LanguageModelToolCallPart("done", "read", { index: 1 })] },
			{ role: 1, content: [new host.LanguageModelToolResultPart("done", [new host.LanguageModelTextPart("result")])] },
		];
		await assert.rejects(send([], { messages }), (error) => {
			assert.equal(error.name, "GeminiHistorySignatureError");
			assert.match(error.message, /check earlier tool results/i);
			assert.doesNotMatch(error.message, /run the tool again/i);
			return true;
		});
		assert.equal(posts.length, 0);
		assert.deepEqual(visible, []);
		assert.equal((await recent()).errorCode, "GEMINI_HISTORY_SIGNATURE_MISSING");
		assert.equal(warning.mock.callCount(), 1);
		assert.match(warning.mock.calls[0].arguments[0], /check earlier tool results/i);
	});

	await t.test("Copilot retries of one missing history signature remain errors but warn only once", async (t) => {
		const warning = t.mock.method(host.window, "showWarningMessage");
		const session = randomUUID();
		const messages = [
			prompt,
			{ role: 2, content: [new host.LanguageModelToolCallPart("done", "read", { index: 1 })] },
			{ role: 1, content: [new host.LanguageModelToolResultPart("done", [new host.LanguageModelTextPart("result")])] },
		];
		const fail = async (options = {}) => {
			await assert.rejects(send([], { messages, session, bridge: true, ...options }), /check earlier tool results/i);
			assert.equal(posts.length, 0);
			assert.deepEqual(visible, []);
			assert.deepEqual(usageParts, []);
			const report = await recent();
			assert.equal(report.errorCode, "GEMINI_HISTORY_SIGNATURE_MISSING");
			assert.deepEqual(report.replay.tools, { eligible: 1, included: 0 });
			assert.equal(report.replay.coverage, "missing");
			return report.id;
		};
		const original = await fail();
		for (let i = 0; i < 5; i++) assert.equal(await fail(), original);
		assert.equal(warning.mock.callCount(), 1);
		assert.notEqual(await fail(), original);
		await fail({ session: randomUUID() });
		await fail({ tools: [{ name: "different", description: "different tool" }] });
		await fail({
			messages: [
				prompt,
				messages[1],
				{ role: 1, content: [new host.LanguageModelToolResultPart("done", [new host.LanguageModelTextPart("changed")])] },
			],
		});
		await fail({ bridge: false });
		assert.equal(warning.mock.callCount(), 6);

		// New signed history in this session must be usable immediately.
		await send([stop(fresh)], { session, bridge: true });
		const call = visible.find((p) => p instanceof host.LanguageModelToolCallPart);
		await send([stop({ text: "done" })], {
			session,
			bridge: true,
			messages: [
				prompt,
				{ role: 2, content: [call] },
				{ role: 1, content: [new host.LanguageModelToolResultPart(call.callId, [new host.LanguageModelTextPart("result")])] },
			],
		});
		assert.equal(posts.length, 1);
		assert.deepEqual(posts[0].contents[1].parts, [fresh]);
		assert.equal((await recent()).outcome, "completed");
	});

	await t.test("a second invalid generation cannot submit tools or trigger a third request", async (t) => {
		const warning = t.mock.method(host.window, "showWarningMessage");
		await assert.rejects(send([stop(missing), stop(missing), stop(fresh)]));
		assert.equal(posts.length, 2);
		assert.deepEqual(visible, []);
		assert.equal((await recent()).attempts[1].errorCode, "GEMINI_SIGNATURE_MISSING");
		assert.match(warning.mock.calls[0].arguments[0], /One retry failed/);
	});

	for (const [status, severity, reason, action] of [
		[401, "error", /model access or update the provider-group API key/, "Manage Models"],
		[402, "error", /quota exceeded/, "Open Dashboard"],
		[429, "warning", /rate limit reached/, "Open Settings"],
		[503, "error", /server error \(HTTP 503\)/, "Open Dashboard"],
	]) {
		await t.test(`a signature retry ending in HTTP ${status} offers the final error action without retrying again`, async (t) => {
			const error = t.mock.method(host.window, "showErrorMessage");
			const warning = t.mock.method(host.window, "showWarningMessage");
			await assert.rejects(send([stop(missing), () => new Response("Failure", { status }), stop(fresh)]));
			const run = await recent();
			assert.equal(posts.length, 2);
			assert.deepEqual(visible, []);
			assert.equal(run.attempts[0].errorCode, "GEMINI_SIGNATURE_MISSING");
			assert.equal(run.attempts[1].trigger, "signature_retry");
			assert.equal(run.attempts[1].httpStatus, status);
			assert.equal(error.mock.callCount() + warning.mock.callCount(), 1);
			const notice = severity === "error" ? error : warning;
			assert.equal(notice.mock.callCount(), 1);
			const [message, ...actions] = notice.mock.calls[0].arguments;
			assert.match(message, reason);
			assert.ok(actions.includes(action));
			assert.ok(actions.includes("Copy Diagnostic Report"));
		});
	}

	await t.test("opt-in exact prefix suppression tolerates chunk boundary changes only", async () => {
		const first = stop(preamble, missing);
		await send([first, event([{ text: "Read" }]) + stop({ text: "ing now. Ready." }, fresh)], { configuration: match });
		assert.equal(posts.length, 2);
		assert.deepEqual(
			visible.map((p) => p.value ?? p.input),
			["Reading now.", " Ready.", { index: 1 }]
		);
		assert.equal((await recent()).attempts[0].retryDecision, "retry_matching_prefix");
		for (const second of [
			stop({ text: "reading now." }, fresh),
			stop({ text: "Read" }, fresh),
			stop({ text: "Read" }),
			stop(preamble, { text: "hidden" }, missing),
			event([preamble, { text: "truncated" }], "MAX_TOKENS"),
		]) {
			await assert.rejects(send([first, second], { configuration: match }));
			assert.equal(posts.length, 2);
			assert.deepEqual(visible, [new host.LanguageModelTextPart(preamble.text)]);
			assert.equal((await recent()).delivery.toolsAttempted, 0);
		}
	});

	await t.test("short buffering discards the failed preamble before a different valid answer", async () => {
		for (const bufferMs of [1000, 2000]) {
			await send([stop(preamble, missing), stop({ text: "Replacement" }, fresh)], {
				configuration: { ...match, "gemini.toolBufferMs": bufferMs },
			});
			assert.equal(posts.length, 2);
			assert.deepEqual(
				visible.map((p) => p.value ?? p.input),
				["Replacement", { index: 1 }]
			);
			assert.equal((await recent()).attempts[0].retryDecision, "retry");
		}
	});

	await t.test("throwing reporters stop the stream without resubmitting pending or attempted calls", async () => {
		for (const reply of [stop(preamble, missing), stop(fresh, parallel)]) {
			await assert.rejects(
				send([reply, stop(fresh)], {
					configuration: match,
					report() {
						throw Error("private reporter error");
					},
				})
			);
			assert.equal(posts.length, 1);
			assert.equal(visible.length, 1);
			const run = await recent();
			assert.equal(run.delivery.uncertain, true);
			assert.equal(run.errorCode, "DELIVERY_UNCERTAIN");
			assert.equal(run.delivery.toolsAttempted, reply === stop(fresh, parallel) ? 1 : 0);
			assert.equal(run.delivery.toolsSubmitted, 0);
			assert.doesNotMatch(JSON.stringify(run), /private reporter/);
		}
	});

	await t.test("cancellation discards buffered output and cancels all listeners", async () => {
		const listeners = new Set();
		const cancelToken = {
			isCancellationRequested: false,
			onCancellationRequested(fn) {
				listeners.add(fn);
				return { dispose: () => listeners.delete(fn) };
			},
		};
		const stalled = () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(event([preamble, missing])));
						setImmediate(() => {
							cancelToken.isCancellationRequested = true;
							for (const listener of listeners) listener();
						});
					},
				})
			);
		await assert.rejects(
			send([stalled], { cancelToken, configuration: { ...match, "gemini.toolBufferMs": 1000 } }),
			host.CancellationError
		);
		assert.equal(posts.length, 1);
		assert.deepEqual(visible, []);
		assert.equal(listeners.size, 0);
		assert.equal((await recent()).outcome, "cancelled");
	});

	await t.test("a failed delayed handoff stops even if no more bytes arrive", { timeout: 4000 }, async () => {
		let stopped = false;
		const pending = () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(event([preamble])));
					},
					cancel() {
						stopped = true;
					},
				})
			);
		await assert.rejects(
			send([pending, stop(fresh)], {
				configuration: { "gemini.toolBufferMs": 1000 },
				report() {
					throw Error("uncertain delivery");
				},
			})
		);
		assert.equal(stopped, true);
		assert.equal(posts.length, 1);
		assert.equal((await recent()).errorCode, "DELIVERY_UNCERTAIN");
	});
});
