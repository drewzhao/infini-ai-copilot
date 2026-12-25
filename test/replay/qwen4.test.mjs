import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import host from "./provider.cjs";

const id = "qwen4-max";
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

// Qwen returns plaintext reasoning, with neither a summary nor an encrypted payload.
function output(turn, answer) {
	return [
		{
			type: "reasoning",
			id: "rs_" + turn,
			content: [{ type: "reasoning_text", text: "synthetic " + turn + " 推理 " }],
			summary: [],
			encrypted_content: null,
		},
		answer
			? { type: "message", id: "msg_" + turn, role: "assistant", content: [{ type: "output_text", text: answer }] }
			: {
					type: "function_call",
					call_id: "call_abcdefghijklmno_" + turn,
					name: "read_marker",
					arguments: '{"record":281}',
				},
	];
}

for (const endpoint of ["chat/completions", "responses"]) {
	test(id + " restores ordinary and tool reasoning after reload on " + endpoint, async (t) => {
		const workspace = await mkdtemp(join(tmpdir(), "genstudio-qwen4-"));
		t.after(() => rm(workspace, { recursive: true, force: true }));
		const key = randomBytes(32);
		// Copilot identifies the same session even when different windows serve it.
		const modelOptions = { _conversationId: randomUUID(), _enableThinking: true };
		const chat = endpoint === "chat/completions";
		const config = { retry: { enabled: false } };
		// No capability metadata or picker override. Chat must work without a route override.
		if (!chat) config.modelRoutes = [{ pattern: id, transport: "responses" }];
		t.mock.method(host.workspace, "getConfiguration", (section) => ({
			get: (k, fallback) => (section === "genstudio" ? config[k] : undefined) ?? fallback,
			inspect: (k) => ({ globalValue: section === "genstudio" ? config[k] : undefined }),
		}));
		const sent = [];
		let stream;
		t.mock.method(globalThis, "fetch", async (url, init) => {
			if (init.method === "GET")
				return Response.json({ object: "list", data: [{ id, object: "model", model_type: "大语言模型" }] });
			assert.equal(url, "https://cloud.infini-ai.com/maas/v1/" + endpoint);
			sent.push(JSON.parse(init.body));
			return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
		});

		const history = [message(User, "Read record 281.")];
		async function request(answer, disabled = false, empty = disabled) {
			const turn = sent.length + 1;
			const usage = {
				prompt_tokens: 39217,
				completion_tokens: 83,
				prompt_tokens_details: { cached_tokens: 9456 },
				completion_tokens_details: { reasoning_tokens: 32 },
			};
			if (chat) {
				stream = chatFixture({ turn, tool: !answer, answer, empty }).replace(
					"data: [DONE]",
					"data: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]"
				);
			} else {
				const response = {
					model: id,
					status: "completed",
					output: output(turn, answer),
					usage: {
						input_tokens: 39217,
						output_tokens: 83,
						input_tokens_details: { cached_tokens: 9456 },
						output_tokens_details: { reasoning_tokens: 32 },
					},
				};
				stream = "data: " + JSON.stringify({ type: "response.completed", response }) + "\n\n";
			}
			const session = await host.openProvider({
				baseUrl: "http://127.0.0.1:1",
				workspace,
				key,
				diagnostics: true,
				servingWindow: String(turn),
			});
			try {
				const model = session.models.find((m) => m.id === id);
				assert.equal(model?.capabilities.toolCalling, true);
				const parts = [];
				await session.provider.provideLanguageModelChatResponse(
					model,
					history,
					{
						modelOptions,
						tools,
						toolMode: host.LanguageModelChatToolMode.Auto,
						...(disabled && { modelConfiguration: { thinkingMode: "disabled" } }),
					},
					{
						report: (part) => {
							parts.push(part);
							// A host that rejects optional metadata must not repeat a tool call.
							if (turn === 1 && part.mimeType === "usage") throw new Error("unsupported metadata");
						},
					},
					session.token
				);
				assert.equal(sent.length, turn);
				const body = sent.at(-1);
				assert.equal(body.model, id);
				assert.equal(body.tools.length, 1);
				assert.equal(body.thinking, undefined);
				assert.equal(body.enable_thinking, chat ? !disabled : undefined);
				assert.equal(body.preserve_thinking, chat && !disabled ? true : undefined);
				assert.equal(parts.filter((part) => part.mimeType === "usage").length, 1);
				assert.equal(parts.at(-1).mimeType, "usage");
				assert.deepEqual(JSON.parse(Buffer.from(parts.at(-1).data).toString()), { ...usage, total_tokens: 39300 });
				const { replay, delivery, outcome } = (await session.provider.getRequestHistory()).recent[0];
				assert.equal(outcome, "completed");
				assert.equal(delivery.uncertain, false);
				assert.equal(delivery.otherParts, 0);
				return { body, parts, replay };
			} finally {
				session.dispose();
			}
		}

		// The host passes back only the visible tool call, its result and the plain reply.
		const { parts } = await request();
		const calls = parts.filter((part) => part instanceof host.LanguageModelToolCallPart);
		assert.equal(calls.length, 1);
		const callId = calls[0].callId;
		history.push(
			{ role: Assistant, content: calls },
			{ role: User, content: [new host.LanguageModelToolResultPart(callId, [text("MARKER")])] }
		);
		const result = await request("MARKER");
		assert.deepEqual(result.replay.tools, { eligible: 1, included: 1 });
		history.push(message(Assistant, "MARKER"), message(User, "Repeat."));
		const { body, replay } = await request("MARKER");
		assert.deepEqual(replay.ordinary, { eligible: 1, included: 1 });
		assert.deepEqual(replay.tools, { eligible: 1, included: 1 });
		assert.equal(replay.coverage, "complete");
		if (chat) {
			assert.equal(result.body.messages[1].reasoning_content, "synthetic 1 推理 ");
			assert.equal(result.body.messages[1].tool_calls[0].id, callId);
			assert.equal(result.body.messages[2].tool_call_id, callId);
			assert.deepEqual(body.messages.slice(0, 3), result.body.messages);
			assert.equal(body.messages[3].reasoning_content, "synthetic 2 推理 ");
			// The model may omit reasoning on a normal reply with thinking enabled.
			// A manually rewritten prefix has no recorded compaction binding.
			// Matching reply text alone must not authorize even an empty observation.
			history.push(message(Assistant, "MARKER"), message(User, "Answer briefly."));
			await request("SHORT", false, true);
			history.splice(0, history.length, message(User, "Summary"), message(Assistant, "SHORT"), message(User, "More."));
			const retained = await request("NEXT");
			assert.equal(retained.replay.empty, undefined);
			assert.equal(retained.replay.coverage, "missing");
			assert.equal(retained.body.messages[1].reasoning_content, undefined);
			history.push(message(Assistant, "NEXT"), message(User, "Continue."));
			const continuation = await request("DONE");
			assert.equal(continuation.replay.coverage, "partial");
			assert.equal(continuation.replay.empty, undefined);
			assert.deepEqual(continuation.replay.ordinary, { eligible: 2, included: 1 });
			history.push(message(Assistant, "DONE"), message(User, "Stop thinking."));
			const disabled = await request("OK", true);
			assert.ok(disabled.body.messages.every((m) => !("reasoning_content" in m)));
			// Copilot summarizes the tool result before the ordinary answer has
			// joined history. Both requests see the same pre-answer prefix.
			const system = message(host.LanguageModelChatMessageRole.System, "Agent");
			const dated = message(User, "<current_datetime>2026-12-24T08:00:00Z</current_datetime>\n\nRead marker.");
			history.splice(0, history.length, system, dated);
			const tool = (await request()).parts.find((part) => part instanceof host.LanguageModelToolCallPart);
			history.push(
				{ role: Assistant, content: [tool] },
				{ role: User, content: [new host.LanguageModelToolResultPart(tool.callId, [text("MARKER")])] }
			);
			const answered = await request("MARKER");
			assert.equal(answered.replay.tools.included, 1);
			const original = "synthetic " + sent.length + " 推理 ";
			history.push(
				message(
					User,
					"Please create a detailed summary of the conversation so far. The history is being compacted so moving forward, respond only with the summary text."
				)
			);
			await request("Read the marker.");
			const wrapper =
				"Some of the conversation history has been summarized to free up context.\n\n" +
				"You were originally given instructions from a user over one or more turns. Here were the user messages:\n" +
				"<user_message>\nRead marker.\n</user_message>\n\nHere is a summary of the prior context:\n<summary>\nRead the marker.\n</summary>\n";
			history.splice(
				0,
				history.length,
				system,
				message(User, wrapper),
				message(Assistant, "MARKER"),
				message(User, "Continue.")
			);
			const restored = await request("Next.");
			assert.equal(restored.replay.coverage, "complete");
			assert.equal(restored.body.messages[2].reasoning_content, original);
			assert.equal(restored.body.messages.length, 4);
			history[1] = message(User, wrapper.replace("Read the marker.", "Edited."));
			const edited = await request("Goodbye.");
			assert.equal(edited.replay.coverage, "missing");
			assert.equal(edited.body.messages[2].reasoning_content, undefined);
		} else {
			assert.equal(body.store, false);
			assert.deepEqual(result.body.input.slice(1), [
				...output(1),
				{ type: "function_call_output", call_id: callId, output: "MARKER" },
			]);
			assert.deepEqual(body.input.slice(0, -1), [...result.body.input, ...output(2, "MARKER")]);
		}
	});
}
