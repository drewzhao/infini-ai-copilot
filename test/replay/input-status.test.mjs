import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import host from "./provider.cjs";

const { System, User } = host.LanguageModelChatMessageRole;
const message = (value, role = User) => ({ role, content: [new host.LanguageModelTextPart(value)] });
const id = "qwen4-max";

async function open(t) {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-input-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const shown = [];
	const item = {
		show() {
			shown.push({ text: this.text, tooltip: this.tooltip, warning: !!this.backgroundColor });
		},
	};
	const pending = [];
	t.mock.method(host.workspace, "getConfiguration", () => ({
		get: (_k, fallback) => fallback,
		inspect: () => ({}),
	}));
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		if (init.method === "GET")
			return Response.json({
				object: "list",
				data: [
					{
						id,
						object: "model",
						model_type: "大语言模型",
						context_length: 1048576,
						max_output_length: 262144,
					},
				],
			});
		const send = pending.shift();
		assert.ok(send);
		return send();
	});
	const session = await host.openProvider({
		workspace,
		key: randomBytes(32),
		baseUrl: "http://127.0.0.1:1",
		statusBarItem: item,
	});
	t.after(session.dispose);
	const model = session.models.find((m) => m.id === id);
	assert.equal(model.maxInputTokens, 967232);
	function ask(usage, messages = [message("核对报表".repeat(250))], opts = {}, gate) {
		const parts = [];
		pending.push(async () => {
			await gate;
			const s = chatFixture({ answer: "OK", turn: 1 });
			const stream = usage
				? s.replace("data: [DONE]", "data: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]")
				: s;
			return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
		});
		return session.provider
			.provideLanguageModelChatResponse(
				model,
				messages,
				{
					modelOptions: {},
					tools: [],
					toolMode: host.LanguageModelChatToolMode.Auto,
					...opts,
				},
				{ report: (part) => parts.push(part) },
				session.token
			)
			.then(() => parts);
	}
	return { shown, item, ask };
}

test("the status bar changes from estimated to actual input, counting cached and reasoning tokens only once", async (t) => {
	const { shown, ask } = await open(t);
	const parts = await ask({
		prompt_tokens: 483616,
		completion_tokens: 256,
		prompt_tokens_details: { cached_tokens: 7901 },
		completion_tokens_details: { reasoning_tokens: 112 },
	});
	assert.equal(shown.length, 2);
	assert.match(shown[0].text, /Est\. <1%/);
	assert.match(shown[0].tooltip, /Estimated input 604 \/ 967,232/);
	assert.match(shown[0].tooltip, /may exclude reasoning/);
	assert.doesNotMatch(shown[1].tooltip, /may exclude reasoning/);
	assert.match(shown[1].text, /API 50%/);
	assert.match(shown[1].tooltip, /API input 483,616 \/ 967,232/);
	assert.match(shown[1].tooltip, /API output 256/);
	assert.doesNotMatch(shown[1].tooltip, /核对报表/);
	assert.equal(parts.filter((p) => p.mimeType === "usage").length, 1);
});

test("only the current tool list contributes to the estimate and API counts replace it", async (t) => {
	const { shown, ask } = await open(t);
	const tool = { name: "read_project", description: "读取项目配置".repeat(100), inputSchema: { type: "object" } };
	const usage = { prompt_tokens: 1010, completion_tokens: 10 };
	await ask(usage, undefined, { tools: [tool] });
	await ask(usage);
	assert.equal(shown.length, 4);
	const estimate = (i) => Number(shown[i].tooltip.match(/Estimated input ([\d,]+)/)[1].replaceAll(",", ""));
	assert.ok(estimate(0) > estimate(2) + 350);
	assert.equal(estimate(2), 604);
	assert.match(shown[1].tooltip, /API input 1,010/);
	assert.deepEqual(shown[1], shown[3]);
	assert.doesNotMatch(shown[0].tooltip, /读取项目配置|read_project/);
});

test("missing usage keeps an estimate and a partial input cannot invent an output", async (t) => {
	const { shown, ask } = await open(t);
	await ask({ prompt_tokens: 901000, completion_tokens: 4 });
	assert.equal(shown.at(-1).warning, true);
	await ask(undefined);
	assert.match(shown.at(-1).text, /Est\./);
	assert.equal(shown.at(-1).warning, false);
	const parts = await ask({ prompt_tokens: 8050 });
	assert.match(shown.at(-1).tooltip, /API input 8,050/);
	assert.doesNotMatch(shown.at(-1).tooltip, /API output/);
	assert.equal(parts.filter((p) => p.mimeType === "usage").length, 0);
});

test("an earlier completion and background work cannot overwrite a newer chat", async (t) => {
	const { ask, shown } = await open(t);
	const gate = Promise.withResolvers();
	const old = ask({ prompt_tokens: 100, completion_tokens: 1 }, undefined, {}, gate.promise);
	try {
		await ask({ prompt_tokens: 12345, completion_tokens: 24 });
	} finally {
		gate.resolve();
	}
	await old;
	assert.match(shown.at(-1).tooltip, /API input 12,345/);
	const before = shown.length;
	const title = "You are an expert in crafting ultra-compact titles for chatbot conversations.";
	const progress =
		"You are an expert in writing short, catchy, and encouraging progress messages for a coding assistant.";
	const local =
		"The conversation has grown too large for the context window and must be compacted now. Your ONLY task right now is to produce a comprehensive summary of the conversation so far.";
	const copilot =
		"Please create a detailed summary of the conversation so far. The history is being compacted now, respond only with the summary text.";
	const summary =
		"Your task is to create a comprehensive, detailed summary of the entire conversation that captures all essential information needed to seamlessly continue the work without any loss of context.";
	const request =
		"Summarize the conversation history so far, paying special attention to the most recent agent commands and tool results that triggered this summarization. Include all important tool calls and their results as part of the appropriate sections, with special emphasis on the most recent operations.";
	const opus =
		"IMPORTANT: Do NOT call any tools. Your only task is to generate a text summary of the conversation. Do not attempt to execute any actions or make any tool calls.";
	for (const messages of [
		[message(title, System), message("Please write a brief title for the following request:\n\nHello")],
		[message(progress, System), message("Please generate exactly three messages.")],
		[message("Please read this."), message(local)],
		[message("Please read this."), message(local + "\n\n" + opus + "\n")],
		[message(summary, System), message("History"), message(request + "\n")],
		[message("Read"), message(copilot)],
	])
		await ask({ prompt_tokens: 500, completion_tokens: 32 }, messages);
	assert.equal(shown.length, before);
	await ask({ prompt_tokens: 450, completion_tokens: 1 }, [message(request)]);
	assert.match(shown.at(-1).tooltip, /API input 450/);
	await ask({ prompt_tokens: 500, completion_tokens: 32 }, [message(progress)]);
	assert.match(shown.at(-1).tooltip, /API input 500/);
});

test("a broken status bar cannot fail a completed response", async (t) => {
	const { item, ask } = await open(t);
	item.show = () => {
		throw new Error("closed window");
	};
	const parts = await ask({ prompt_tokens: 42, completion_tokens: 2 });
	assert.ok(parts.some((p) => p.value === "OK"));
});
