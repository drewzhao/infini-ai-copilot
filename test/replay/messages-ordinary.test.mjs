import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import host from "./provider.cjs";
import dialect from "../../out/reasoningDialect.js";

const { User, Assistant } = host.LanguageModelChatMessageRole;
const text = (value) => new host.LanguageModelTextPart(value);
const message = (role, value) => ({ role, content: [text(value)] });
const tools = ["read_marker", "find_marker"].map((name) => ({
	name,
	description: name,
	inputSchema: { type: "object", properties: {} },
}));
const call = { type: "tool_use", id: "call_abcdefghijklmno_2", name: "read_marker", input: {} };

function response(block, answer) {
	const usage = { input_tokens: 17, cache_read_input_tokens: 1024 };
	const events = [
		{ type: "message_start", message: { type: "message", role: "assistant", content: [], usage } },
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: block.thinking } },
	];
	if (block.signature)
		events.push({
			type: "content_block_delta",
			index: 0,
			delta: { type: "signature_delta", signature: block.signature },
		});
	events.push(
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: answer ? { type: "text", text: "" } : call }
	);
	if (answer) events.push({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: answer } });
	events.push(
		{ type: "content_block_stop", index: 1 },
		{ type: "message_delta", delta: { stop_reason: answer ? "end_turn" : "tool_use" } },
		{ type: "message_stop" }
	);
	return events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
}

const legacyToolOnlyModels = ["kimi-k3", "kimi-k3.1-pro", "minimax-m4", "minimax-m2.7"];
for (const id of [...legacyToolOnlyModels, "qwen4-max"]) {
	test(id + " Messages restores ordinary and tool thinking across encrypted provider reloads", async (t) => {
		const workspace = await mkdtemp(join(tmpdir(), "genstudio-messages-ordinary-"));
		t.after(() => rm(workspace, { recursive: true, force: true }));
		const key = randomBytes(32);
		const chat = randomUUID();
		const config = {
			modelRoutes: [{ pattern: id, transport: "anthropic" }],
			retry: { enabled: false },
		};
		t.mock.method(host.workspace, "getConfiguration", (section) => ({
			get: (k, fallback) => (section === "genstudio" ? config[k] : undefined) ?? fallback,
			inspect: (k) => ({ globalValue: section === "genstudio" ? config[k] : undefined }),
		}));
		const blocks = [1, 2, 3, 4].map((n) => ({
			type: "thinking",
			thinking: " synthetic thought " + n + " ",
			...(id.startsWith("minimax") && { signature: "signature-" + n }),
		}));
		let reply;
		const sent = [];
		t.mock.method(globalThis, "fetch", async (url, init) => {
			if (init.method === "GET")
				return Response.json({ object: "list", data: [{ id, object: "model", model_type: "大语言模型" }] });
			assert.equal(url, "https://cloud.infini-ai.com/maas/v1/messages");
			sent.push(JSON.parse(init.body));
			return new Response(reply, { headers: { "Content-Type": "text/event-stream" } });
		});

		const history = [message(User, "Ready?")];
		async function request(turn, answer, conversationId = chat) {
			reply = response(blocks[turn - 1], answer);
			const before = sent.length;
			const session = await host.openProvider({
				baseUrl: "http://127.0.0.1:1",
				workspace,
				key,
				diagnostics: true,
				servingWindow: String(before % 2),
			});
			try {
				const parts = [];
				const selected = session.models.find((m) => m.id === id);
				assert.equal(selected?.capabilities.toolCalling, true, id + " should be Agent-ready without a tools override");
				await session.provider.provideLanguageModelChatResponse(
					selected,
					history,
					{
						modelOptions: { _conversationId: conversationId, _enableThinking: true },
						tools: before % 2 ? [...tools].reverse() : tools,
						toolMode: host.LanguageModelChatToolMode.Auto,
					},
					{ report: (p) => parts.push(p) },
					session.token
				);
				assert.equal(sent.length, before + 1);
				const body = sent.at(-1);
				assert.equal(body.model, id);
				assert.equal(body.enable_thinking, undefined);
				assert.equal(body.preserve_thinking, undefined);
				const record = (await session.provider.getRequestHistory()).recent[0];
				return { body, record, parts };
			} finally {
				session.dispose();
			}
		}

		// The host restores only visible replies, tool calls and results.
		await request(1, "Ready.");
		history.push(message(Assistant, "Ready."), message(User, "Read the marker."));
		const second = await request(2);
		assert.deepEqual(second.body.messages[1].content, [blocks[0], { type: "text", text: "Ready." }]);
		const calls = second.parts.filter((p) => p instanceof host.LanguageModelToolCallPart);
		assert.equal(calls.length, 1);
		history.push(
			{ role: Assistant, content: calls },
			{ role: User, content: [new host.LanguageModelToolResultPart(calls[0].callId, [text("MARKER")])] }
		);
		const third = await request(3, "MARKER");
		assert.deepEqual(third.body.messages[3].content, [blocks[1], call]);
		history.push(message(Assistant, "MARKER"), message(User, "Continue."));
		const { body, record } = await request(4, "OK");
		assert.deepEqual(body.tools, third.body.tools);
		assert.deepEqual(body.messages.slice(0, third.body.messages.length), third.body.messages);
		assert.deepEqual(body.messages[5].content, [blocks[2], { type: "text", text: "MARKER" }]);
		assert.deepEqual(record.replay.ordinary, { eligible: 2, included: 2 });
		assert.deepEqual(record.replay.tools, { eligible: 1, included: 1 });
		assert.equal(record.replay.coverage, "complete");
		assert.equal(record.promptCache.history, "appended");
		assert.equal(record.promptCache.read, "hit");

		if (!legacyToolOnlyModels.includes(id)) return;
		// Simulate the previous Messages policy in a separate conversation. It
		// recorded tool calls but never captured the matching ordinary reply.
		const oldChat = randomUUID();
		const resolve = dialect.resolveReasoningDialectProfile;
		const legacy = t.mock.method(dialect, "resolveReasoningDialectProfile", (input) => {
			const profile = resolve(input);
			return input.transport === "anthropic" && input.modelId === id
				? { ...profile, id: "anthropic-messages-compatible", replayScope: "tool-call-assistant-messages" }
				: profile;
		});
		const saved = history.splice(1);
		await request(1, "Ready.", oldChat);
		history.push(...saved.slice(0, 2));
		const old = await request(2, undefined, oldChat);
		assert.equal(old.record.replay.ordinary, undefined);
		assert.deepEqual(old.body.messages[1].content, [{ type: "text", text: "Ready." }]);
		legacy.mock.restore();

		// Resume after upgrading. Keep the saved tool turn, don't copy the
		// identical reply's thinking from the other chat, and capture new replies.
		history.push(...saved.slice(2, 4));
		const upgraded = await request(3, "MARKER", oldChat);
		assert.deepEqual(upgraded.body.messages[1].content, [{ type: "text", text: "Ready." }]);
		assert.deepEqual(upgraded.body.messages[3].content, [blocks[1], call]);
		assert.deepEqual(upgraded.record.replay.ordinary, { eligible: 1, included: 0 });
		assert.deepEqual(upgraded.record.replay.tools, { eligible: 1, included: 1 });
		assert.equal(upgraded.record.outcome, "completed");
		history.push(...saved.slice(4));
		const continued = await request(4, "OK", oldChat);
		assert.deepEqual(continued.body.messages[5].content, [blocks[2], { type: "text", text: "MARKER" }]);
		assert.deepEqual(continued.record.replay.ordinary, { eligible: 2, included: 1 });
	});
}
