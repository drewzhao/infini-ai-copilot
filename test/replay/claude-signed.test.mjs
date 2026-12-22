import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import host from "./provider.cjs";

function parallelTools() {
	const second = [
		{
			type: "content_block_start",
			index: 3,
			content_block: { type: "tool_use", id: "call_abcdefghijklmno_3", name: "read_marker", input: {} },
		},
		{ type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"record":282}' } },
		{ type: "content_block_stop", index: 3 },
	]
		.map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n")
		.join("");
	return messagesFixture({ turn: 2, tool: true }).replace("event: message_delta", second + "event: message_delta");
}

function signedBlocks(turn) {
	return [
		{ type: "thinking", thinking: "synthetic " + turn + " 推理 ", signature: "signature-" + turn },
		{ type: "redacted_thinking", data: "redacted-" + turn },
	];
}
const text = (value) => new host.LanguageModelTextPart(value);
const message = (role, value) => ({ role, content: [text(value)] });
const { System, User, Assistant } = host.LanguageModelChatMessageRole;
const tools = ["read_marker", "list_markers"].map((name) => ({
	name,
	description: "Find a marker",
	inputSchema: { type: "object", properties: { record: { type: "integer" } } },
}));
const thinking = (body) =>
	body.messages.flatMap((m) =>
		Array.isArray(m.content) ? m.content.filter((c) => c.type === "thinking" || c.type === "redacted_thinking") : []
	);

for (const id of [
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"claude-opus-5",
	"claude-fable-5",
	"claude-fable-5-1",
	"claude-opus-4-8",
	"claude-opus-4-7",
	"claude-opus-4-6",
	"claude-sonnet-4-6",
])
	test(
		id +
			" cloud Messages restores signed replies and parallel tools only under the original prompt across restarts",
		async (t) => {
			const adaptive = id.includes("-4-");
			const workspace = await mkdtemp(join(tmpdir(), "genstudio-signed-"));
			t.after(() => rm(workspace, { recursive: true, force: true }));
			const key = randomBytes(32);
			const chat = randomUUID();
			// Exercise both the window hand-off and reopening the same workspace.
			const acrossWindows = !id.includes("sonnet");
			t.mock.method(host.workspace, "getConfiguration", () => ({
				get: (_, fallback) => fallback,
				inspect: () => ({}),
			}));
			let reply;
			const sent = [];
			t.mock.method(globalThis, "fetch", async (url, init) => {
				if (init.method === "GET")
					return Response.json({
						object: "list",
						data: [{ id, object: "model", model_type: "大语言模型", supported_protocols: ["messages"] }],
					});
				assert.equal(url, "https://cloud.infini-ai.com/maas/v1/messages");
				const body = JSON.parse(init.body);
				assert.equal(body.model, id);
				sent.push(body);
				return new Response(reply, { headers: { "Content-Type": "text/event-stream" } });
			});
			const history = [message(System, "Check the marker."), message(User, "Ready?")];
			async function request(
				response,
				{
					messages = history,
					apiKey,
					conversationId = chat,
					inventory = tools,
					toolMode = host.LanguageModelChatToolMode.Auto,
					thinkingMode,
				} = {}
			) {
				reply = response;
				const session = await host.openProvider({
					baseUrl: "http://127.0.0.1:1",
					workspace,
					diagnostics: true,
					key,
					apiKey,
					servingWindow: acrossWindows ? String(sent.length % 2) : undefined,
				});
				try {
					const parts = [];
					const before = sent.length;
					await session.provider.provideLanguageModelChatResponse(
						session.models.find((m) => m.id === id),
						messages,
						{
							modelOptions: { _conversationId: conversationId, ...(acrossWindows ? { _enableThinking: true } : {}) },
							modelConfiguration: { thinkingMode },
							tools: inventory,
							toolMode,
						},
						{ report: (p) => parts.push(p) },
						session.token
					);
					assert.equal(sent.length, before + 1);
					const record = (await session.provider.getRequestHistory()).recent[0];
					return { body: sent.at(-1), parts, record };
				} finally {
					session.dispose();
				}
			}
			const first = await request(messagesFixture({ turn: 1, answer: "Ready." }));
			assert.deepEqual(first.body.thinking, adaptive ? { type: "adaptive", display: "summarized" } : undefined);
			assert.equal(first.record.promptCache.comparison, "no_baseline");
			history.push({ role: Assistant, content: first.parts }, message(User, "Read two markers."));
			const second = await request(parallelTools(), { inventory: tools.toReversed() });
			assert.deepEqual(thinking(second.body), signedBlocks(1));
			assert.equal(second.record.promptCache.toolsChanged, false);
			assert.equal(second.record.promptCache.history, "appended");
			const calls = second.parts.filter((p) => p instanceof host.LanguageModelToolCallPart);
			assert.equal(calls.length, 2);
			history.push(
				{ role: Assistant, content: second.parts },
				...calls.map((call) => ({
					role: User,
					content: [new host.LanguageModelToolResultPart(call.callId, [text("found")])],
				}))
			);
			const third = await request(messagesFixture({ turn: 3, answer: "Done." }));
			assert.deepEqual(thinking(third.body), [...signedBlocks(1), ...signedBlocks(2)]);
			assert.deepEqual(third.body.messages[3].content.slice(0, 2), signedBlocks(2));
			assert.equal(third.body.messages[4].content.filter((c) => c.type === "tool_result").length, 2);
			history.push({ role: Assistant, content: third.parts }, message(User, "Continue."));
			const plain = messagesFixture({ turn: 4, empty: true, answer: "OK" });
			if (adaptive) {
				const off = await request(plain, { thinkingMode: "disabled" });
				assert.deepEqual(off.body.thinking, { type: "disabled" });
				assert.deepEqual(thinking(off.body), []);
				const required = await request(plain, {
					inventory: [tools[0]],
					toolMode: host.LanguageModelChatToolMode.Required,
				});
				assert.deepEqual(required.body.tool_choice, { type: "tool", name: "read_marker" });
				assert.equal(required.body.thinking, undefined);
				assert.equal(required.record.thinking.effective, "auto");
			}
			for (const changed of [
				{ inventory: [{ ...tools[0], description: "Renamed" }, tools[1]] },
				{ messages: [message(System, "Another task"), ...history.slice(1)] },
				{ messages: [history[0], message(User, "Different"), ...history.slice(2)] },
				{ conversationId: randomUUID() },
				{ conversationId: null },
				{ apiKey: "different-account" },
			]) {
				const { body, record } = await request(plain, changed);
				if (changed.inventory) assert.equal(record.promptCache.toolsChanged, true);
				if (changed.conversationId === null) assert.equal(record.promptCache.comparison, "no_session");
				assert.deepEqual(thinking(body), [], Object.keys(changed)[0]);
				assert.equal(body.messages[4].content.filter((c) => c.type === "tool_result").length, 2);
			}
			// Editing a later user message can retain the earlier signed reply, but
			// invalidates the tool and answer that followed the edit.
			const edited = await request(plain, {
				messages: [...history.slice(0, 3), message(User, "Changed task."), ...history.slice(4)],
			});
			assert.deepEqual(thinking(edited.body), signedBlocks(1));
			const unsigned = messagesFixture({ turn: 4, answer: "Next." })
				.split("\n\n")
				.filter((chunk) => !chunk.includes("signature_delta"))
				.join("\n\n");
			const fourth = await request(unsigned);
			const expected = [...signedBlocks(1), ...signedBlocks(2), ...signedBlocks(3)];
			assert.deepEqual(thinking(fourth.body), expected);
			history.push({ role: Assistant, content: fourth.parts }, message(User, "Another task"));
			const final = await request(plain);
			assert.deepEqual(thinking(final.body), expected);
			// Same input and same visible reply after regeneration, but no signature.
			const before = history.slice(0, 2);
			const after = history.slice(0, 4);
			const regenerated = unsigned.replace("Next.", "Ready.");
			await request(regenerated, { messages: before });
			const conflict = await request(plain, { messages: after });
			assert.deepEqual(thinking(conflict.body), []);
			assert.equal(conflict.record.replay.coverage, "conflict");
			// No text delta: the server returned only a signature and a redacted block.
			const single = { messages: before, inventory: [tools[0]] };
			const next = { messages: after, inventory: single.inventory };
			const signatureOnly = messagesFixture({ turn: 1, answer: "Ready." })
				.split("\n\n")
				.filter((c) => !c.includes("thinking_delta"))
				.join("\n\n");
			await request(signatureOnly, single);
			const followUp = await request(plain, next);
			assert.equal(followUp.record.replay.signatureOnlyBlocks, 1);
			assert.equal(followUp.record.replay.coverage, "complete");
			assert.deepEqual(thinking(followUp.body), [{ ...signedBlocks(1)[0], thinking: "" }, signedBlocks(1)[1]]);
			const required = await request(plain, { ...next, toolMode: host.LanguageModelChatToolMode.Required });
			assert.equal(required.record.promptCache.toolsChanged, false);
			assert.equal(required.record.promptCache.settingsChanged, true);
			assert.deepEqual(thinking(required.body), []);
			const limited = await request(plain.replace('"end_turn"', '"max_tokens"'));
			assert.equal(limited.record.outcome, "incomplete");
			assert.equal(limited.record.promptCache, undefined);
		}
	);
