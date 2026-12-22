import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import host from "./provider.cjs";

const id = "deepseek-v4.1-flash-1017";
const { User, Assistant } = host.LanguageModelChatMessageRole;
const text = (value) => new host.LanguageModelTextPart(value);
const message = (role, value) => ({ role, content: [text(value)] });
const tools = [
	{
		name: "read_marker",
		description: "Read a marker",
		inputSchema: { type: "object", properties: { record: { type: "integer" } }, required: ["record"] },
	},
];
const reasoning = (turn) => [
	{ type: "thinking", thinking: "synthetic " + turn + " 推理 ", signature: "signature-" + turn },
	{ type: "redacted_thinking", data: "redacted-" + turn },
];

test("DeepSeek 1017 defaults to Messages and restores signed replies and tool calls across reloads", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-deepseek-messages-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const key = randomBytes(32);
	// Reproduce the Copilot host hints that identify the same chat across serving windows.
	const modelOptions = { _conversationId: randomUUID(), _enableThinking: true };
	const history = [message(User, "Ready?")];
	const sent = [];
	let stream;
	// Exercise cloud defaults without routing, tools, thinking or replay overrides.
	t.mock.method(host.workspace, "getConfiguration", () => ({
		get: (_, fallback) => fallback,
		inspect: () => ({}),
	}));
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (init.method === "GET")
			return Response.json({ object: "list", data: [{ id, object: "model", model_type: "大语言模型" }] });
		assert.equal(url, "https://cloud.infini-ai.com/maas/v1/messages");
		sent.push(JSON.parse(init.body));
		return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
	});

	async function request(fixture, modelConfiguration) {
		const turn = sent.length + 1;
		stream = messagesFixture({ turn, ...fixture });
		const session = await host.openProvider({
			baseUrl: "http://127.0.0.1:1",
			workspace,
			servingWindow: String(turn),
			key,
			diagnostics: true,
		});
		try {
			const model = session.models.find((m) => m.id === id);
			assert.equal(model?.capabilities.toolCalling, true);
			const { thinkingMode, maxOutputTokens } = model.configurationSchema.properties;
			assert.deepEqual(thinkingMode.enum, ["unset", "disabled", "enabled"]);
			assert.deepEqual(maxOutputTokens.enum.slice(0, 2), [0, 2048]);
			const parts = [];
			await session.provider.provideLanguageModelChatResponse(
				model,
				history,
				{ modelOptions, modelConfiguration, tools, toolMode: host.LanguageModelChatToolMode.Auto },
				{ report: (p) => parts.push(p) },
				session.token
			);
			assert.equal(sent.length, turn);
			const body = sent.at(-1);
			assert.equal(body.model, id);
			if (!modelConfiguration) assert.deepEqual(body.thinking, { type: "enabled", budget_tokens: 1024 });
			const record = (await session.provider.getRequestHistory()).recent[0];
			return { body, parts, record };
		} finally {
			session.dispose();
		}
	}

	// Only visible messages are passed to the next provider.
	await request({ answer: "Ready." });
	history.push(message(Assistant, "Ready."), message(User, "Read record 281."));
	const second = await request({ tool: true });
	assert.deepEqual(second.body.messages[1].content, [...reasoning(1), { type: "text", text: "Ready." }]);
	const calls = second.parts.filter((p) => p instanceof host.LanguageModelToolCallPart);
	assert.equal(calls.length, 1);
	history.push(
		{ role: Assistant, content: calls },
		{ role: User, content: [new host.LanguageModelToolResultPart(calls[0].callId, [text("MARKER")])] }
	);
	const result = await request({ answer: "MARKER", empty: true });
	assert.deepEqual(result.body.messages[3].content, [
		...reasoning(2),
		{ type: "tool_use", id: "call_abcdefghijklmno_2", name: "read_marker", input: { record: 281 } },
	]);
	assert.equal(result.body.messages[4].content[0].tool_use_id, calls[0].callId);

	// A reply with no thinking must stay empty without losing either earlier signature.
	history.push(message(Assistant, "MARKER"), message(User, "Continue."));
	const { body, record } = await request({ answer: "Done." });
	assert.deepEqual(body.messages.slice(0, result.body.messages.length), result.body.messages);
	assert.deepEqual(body.messages[5].content, [{ type: "text", text: "MARKER" }]);
	assert.deepEqual(record.replay.ordinary, { eligible: 1, included: 1 });
	assert.deepEqual(record.replay.tools, { eligible: 1, included: 1 });
	assert.deepEqual(record.replay.signedThinkingBlocks, { eligible: 2, included: 2 });
	assert.equal(record.replay.empty, 1);

	history.push(message(Assistant, "Done."), message(User, "Stop thinking."));
	const disabled = await request({ answer: "OK", empty: true }, { thinkingMode: "disabled" });
	assert.deepEqual(disabled.body.thinking, { type: "disabled" });
	assert.ok(
		!disabled.body.messages
			.flatMap((m) => m.content)
			.some((b) => b.type === "thinking" || b.type === "redacted_thinking")
	);
});
