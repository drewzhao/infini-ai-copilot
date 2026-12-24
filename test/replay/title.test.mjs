// Exercise the real provider and stream parsers. Only VS Code and fetch are simulated.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import host from "./provider.cjs";

const { System, User } = host.LanguageModelChatMessageRole;
const message = (role, value) => ({ role, content: [new host.LanguageModelTextPart(value)] });
// VS Code 1.151.1, AgentHostSessionTitleController._buildTitlePrompt.
// Keep this fixture independent of the extension's title detector.
const system = message(
	System,
	[
		"You are an expert in crafting ultra-compact titles for chatbot conversations.",
		"You are presented with a chat request or conversation, and you reply with only a brief title that captures the main topic.",
		"Write the title in sentence case, not title case.",
		"Preserve product names, abbreviations, code symbols, and proper nouns.",
		"Aim for 3-6 words. Prefer the shortest accurate title.",
		'Drop articles like "a", "an", and "the" unless needed for clarity.',
		'Drop filler and generic framing like "help with", "question about", "request for", or "issue with".',
		"Never describe the chat itself as forked, branched, or continued — title only the underlying topic.",
		"Prefer short, concrete synonyms and omit unnecessary words.",
		"Do not wrap the title in quotes or add trailing punctuation.",
	].join(" ")
);
const initial = [
	system,
	message(User, "Please write a brief title for the following request:\n\nInspect the test file."),
];
const refinement = [
	system,
	message(
		User,
		"Please write a brief title for the following conversation:\n\nUser request:\nInspect the test file.\n\nAgent response:\nOnly a marker was found.\n\nIts current title is: Inspect test file\nReply with that same title unless the text above supports a clearly more accurate one."
	),
];
const qwen = "qwen4-max";
const glm = "glm-5.4";
const kimi = "kimi-k3.1-pro";
const title = "Inspect test fixture";
const event = (payload) => "data: " + JSON.stringify(payload) + "\n\n";
const delta = (value, finish_reason = null) => event({ choices: [{ index: 0, delta: value, finish_reason }] });
const hiddenOnly = (tokens) =>
	delta({ reasoning_content: "private reasoning" }) +
	delta({}, "length") +
	event({
		choices: [],
		usage: { prompt_tokens: 305, completion_tokens: tokens, completion_tokens_details: { reasoning_tokens: tokens } },
	}) +
	"data: [DONE]\n\n";

test("Copilot session titles and short interactive requests", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-title-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const warning = t.mock.method(host.window, "showWarningMessage");
	const error = t.mock.method(host.window, "showErrorMessage");
	const retry = {enabled: true, max_attempts: 2, interval_ms: 1};
 t.mock.method(host.workspace, "getConfiguration", () => ({
		get: (_, fallback) => fallback,
		inspect: (key) => (key === "retry" ? { globalValue: retry } : {}),
	}));
	const models = [qwen, glm, kimi, "kimi-k3"].map((id) => ({ id, object: "model", model_type: "大语言模型" }));
	const posts = [];
	let next;
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (init.method === "GET") return Response.json({ object: "list", data: models });
		const body = JSON.parse(init.body);
		assert.ok(url.endsWith(body.model === glm ? "/v1/messages" : "/v1/chat/completions"));
		posts.push(body);
		if (Array.isArray(next)) return next.shift();
        if (next instanceof Response) return next;
		return new Response(next, { headers: { "content-type": "text/event-stream" } });
	});
	const session = await host.openProvider({ baseUrl: "http://127.0.0.1:1", workspace, key: randomBytes(32) });
	t.after(session.dispose);

    await t.test("requires the known system template, user prefix, roles, shape, budget and no tools", () => {
        const {copilotTitlePurpose} = createRequire(import.meta.url)("../../out/copilotTitle.js");
        const opts = {modelOptions: {max_tokens:32},tools:[]};
        for (const history of [
            [message(User, system.content[0].value), initial[1]],
            [message(System, system.content[0].value + " Extra instruction."), initial[1]],
            [system, message(User, "Write a brief title.")],
            [system, {...initial[1],role:host.LanguageModelChatMessageRole.Assistant}],
            [...initial,initial[1]],
            [system, {...initial[1],content:[...initial[1].content, new host.LanguageModelTextPart("other")]}],
        ]) assert.equal(copilotTitlePurpose(history,opts),undefined);
        for(const options of [{}, {modelOptions:{max_tokens:33}},{...opts,tools:[{name:"read_file"}]}]) {
            assert.equal(copilotTitlePurpose(initial,options),undefined);
        }
    });

	async function ask(history, stream, id = qwen, modelConfiguration = {}, extraLimits = {}) {
		next = stream;
		const parts = [];
		const before = posts.length;
		const model = session.models.find((m) => m.id === id);
		assert.ok(model);
		const request = session.provider.provideLanguageModelChatResponse(
			model,
			history,
			{
				modelConfiguration,
				modelOptions: Object.freeze({
					max_tokens: 32,
					temperature: 0.1,
					top_p: 1,
					_enableThinking: true,
					...extraLimits,
				}),
				tools: [],
				toolMode: host.LanguageModelChatToolMode.Auto,
			},
			{ report: (part) => parts.push(part) },
			session.token
		);
		if (stream instanceof Response && !stream.ok) await assert.rejects(request);
		else await request;
		assert.equal(posts.length, before + (Array.isArray(stream) ? 2 : 1));
		const report = (await session.provider.getRequestHistory()).recent[0];
		assert.equal(report.context.hostMaxTokens, 32);
		assert.doesNotMatch(JSON.stringify(report), /Inspect the test file|private reasoning/);
		assert.ok(!parts.some((p) => p instanceof host.LanguageModelToolCallPart));
		return {
			body: posts.at(-1),
			report,
			text: parts
				.filter((p) => p instanceof host.LanguageModelTextPart)
				.map((p) => p.value)
				.join(""),
		};
	}

	await t.test("both title phases keep the host budget and turn off Qwen thinking", async () => {
		for (const [history, purpose] of [
			[initial, "title-initial"],
			[refinement, "title-refinement"],
		]) {
			const { body, report, text } = await ask(history, chatFixture({ turn: 1, empty: true, answer: title }));
			assert.equal(body.max_tokens, 32);
			assert.equal(body.max_completion_tokens, undefined);
			assert.equal(body.enable_thinking, false);
			assert.equal(body.preserve_thinking, undefined);
			assert.equal(report.purpose, purpose);
			assert.deepEqual(report.thinking, { effective: "disabled", source: "title" });
			assert.equal(report.outcome, "completed");
			assert.equal(text, title);
		}
	});
	await t.test("K3.1 Pro reserves up to 256 tokens at low effort only for recognized titles", async () => {
		const config = Object.freeze({ thinkingMode: "disabled", reasoningEffort: "high" });
		const complete = delta({ content: title }, "stop") + "data: [DONE]\n\n";
		for (const [history, purpose] of [
			[initial, "title-initial"],
			[refinement, "title-refinement"],
		]) {
			const { body, text, report } = await ask(history, complete, kimi, config);
			assert.equal(body.max_tokens, 256);
			assert.equal(report.context.titleMaxTokens, 256);
			assert.equal(body.max_completion_tokens, undefined);
			assert.equal(body.reasoning_effort, "low");
			assert.equal(body.thinking, undefined);
			assert.equal(report.purpose, purpose);
			assert.equal(report.thinking.effective, "enabled");
			assert.equal(text, title);
		}

		const truncated = await ask(initial, hiddenOnly(256), kimi);
		assert.equal(truncated.body.max_tokens, 256);
		assert.equal(truncated.body.reasoning_effort, "low");
		assert.equal(truncated.text, "");
		assert.equal(truncated.report.outcome, "incomplete");
		assert.equal(truncated.report.errorCode, "OUTPUT_LIMIT");
		assert.equal(warning.mock.callCount(), 0);

		const regular = [message(System, "Help with coding."), initial[1]];
		const chat = await ask(regular, complete, kimi, config);
		assert.equal(chat.report.purpose, undefined);
		assert.equal(chat.body.max_tokens, 32);
		assert.equal(chat.report.context.titleMaxTokens, undefined);
		assert.equal(chat.body.reasoning_effort, "high");
		assert.equal(chat.body.thinking, undefined);
		assert.equal((await ask(regular, complete, kimi)).body.reasoning_effort, undefined);
	});

	await t.test("K3.1 Pro title budgets still honor explicit limits and leave K3 unchanged", async () => {
		const complete = delta({ content: title }, "stop") + "data: [DONE]\n\n";
		const picked = await ask(initial, complete, kimi, { maxOutputTokens: 128 });
		assert.equal(picked.body.max_tokens, 128);
		assert.equal(picked.report.context.titleMaxTokens, 128);
		const limited = await ask(refinement, complete, kimi, {}, { max_completion_tokens: 64 });
		assert.equal(limited.body.max_tokens, 64);
		assert.equal(limited.body.max_completion_tokens, undefined);
		assert.equal(limited.report.context.titleMaxTokens, 64);
		const other = await ask(initial, complete, "kimi-k3");
		assert.equal(other.body.max_tokens, 32);
		assert.equal(other.report.context.titleMaxTokens, undefined);
		assert.equal(other.body.reasoning_effort, "max");
	});

	for (const [name, stream] of [
		["reasoning consumes all 32 tokens", hiddenOnly(32)],
		["partial text hits the limit", delta({ content: "Inspect the" }) + delta({}, "length") + "data: [DONE]\n\n"],
		["stream ends without a terminal event", delta({ content: "Partial" })],
		["partial title blocked by provider", delta({content:"Partial"}) + delta({}, "content_filter") + "data: [DONE]\n\n"],
        ["excessively long output", delta({content:"A".repeat(2050)}) + delta({}, "stop") + "data: [DONE]\n\n"],
        ["empty successful response", delta({}, "stop") + "data: [DONE]\n\n"],
		["unexpected tool call", chatFixture({ turn: 2, tool: true, empty: true })],
	]) {
		await t.test("keeps the previous title without a notification when " + name, async () => {
			const { text, report } = await ask(refinement, stream);
			assert.equal(text, "");
			assert.equal(report.purpose, "title-refinement");
			assert.equal(report.outcome, "incomplete");
			assert.equal(warning.mock.callCount(), 0);
			assert.equal(error.mock.callCount(), 0);
		});
	}
	await t.test("Messages titles require a complete answer even if message_stop is present", async () => {
		const stream = messagesFixture({ turn: 3, answer: title });
		const success = await ask(initial, stream, glm);
		assert.equal(success.text, title);
		assert.equal(success.report.purpose, "title-initial");
		assert.equal(success.report.outcome, "completed");
		const failure = await ask(refinement, stream.replace('"end_turn"', '"max_tokens"'), glm);
		assert.equal(failure.text, "");
		assert.equal(failure.report.outcome, "incomplete");
		assert.equal(warning.mock.callCount(), 0);
		assert.equal(error.mock.callCount(), 0);
	});
	await t.test("a background rate-limit retry keeps its diagnostics without a progress toast", async (t) => {
        host.window.withProgress = () => assert.fail("Unexpected progress toast");
        t.after(() => {delete host.window.withProgress;});
        const limited = Response.json({error:{message:"slow down"}}, {status:429,headers:{"retry-after-ms":"2"}});
        const success = new Response(chatFixture({turn:1,empty:true,answer:title}), {headers:{"content-type":"text/event-stream"}});
        const {text,report} = await ask(initial,[limited,success]);
        assert.equal(text,title);
        assert.equal(report.purpose,"title-initial");
        assert.equal(report.outcome,"completed");
        assert.equal(report.attempts[0].transportDecision.action,"retry");
        assert.equal(report.attempts[1].trigger,"transport_retry");
        assert.deepEqual(posts.at(-1),posts.at(-2));
        assert.equal(warning.mock.callCount(),0);
    });
    await t.test("title transport failures stay visible in diagnostics without prompting the user", async () => {
		const denied = Response.json({ error: { code: "insufficient_quota", message: "private-error" } }, { status: 429 });
		const { text, report } = await ask(initial, denied);
		assert.equal(text, "");
		assert.equal(report.purpose, "title-initial");
		assert.equal(report.outcome, "failed");
		assert.equal(report.attempts[0].httpStatus, 429);
		assert.doesNotMatch(JSON.stringify(report), /private-error/);
		assert.equal(warning.mock.callCount(), 0);
		assert.equal(error.mock.callCount(), 0);
	});
	await t.test("32 tokens alone never suppress a user-facing warning or disable thinking", async () => {
		const history = [message(System, "Help with coding."), initial[1]];
		const { body, text, report } = await ask(history, hiddenOnly(32));
		assert.equal(report.purpose, undefined);
		assert.equal(body.max_tokens, 32);
		assert.equal(body.enable_thinking, true);
		assert.equal(body.preserve_thinking, true);
		assert.equal(report.errorCode, "OUTPUT_LIMIT");
		assert.match(text, /no final answer/i);
		assert.equal(warning.mock.callCount(), 1);
		assert.match(warning.mock.calls[0].arguments[0], /output limit/i);
	});
});
