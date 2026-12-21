import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import host from "./provider.cjs";

const model = {
	id: "claude-example",
	object: "model",
	model_type: "大语言模型",
	supported_protocols: ["messages"],
	protocol_capabilities: { messages: { tool_calling: true } },
};
const instructions = ["Use the supplied records.", "Reply in plain text."];
const read = {
	name: "read_record",
	description: "Read one record.",
	inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
};
const list = { name: "list_records", description: "List records.", inputSchema: { type: "object", properties: {} } };

test("discovered Claude model keeps the Messages prefix across provider reloads", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-messages-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const key = randomBytes(32);
	const baseUrl = "http://127.0.0.1:1";
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (init.method === "GET") {
			assert.equal(url, baseUrl + "/v1/models");
			return Response.json({ object: "list", data: [model] });
		}
		assert.equal(init.method, "POST");
		assert.equal(url, baseUrl + "/v1/messages");
		sent.push(JSON.parse(init.body));
		return new Response(messagesFixture({ empty: true, answer: "OK" }), {
			headers: { "Content-Type": "text/event-stream" },
		});
	});

	const { User, Assistant, System } = host.LanguageModelChatMessageRole;
	const message = (role, value) => ({ role, content: [new host.LanguageModelTextPart(value)] });
	// Exercise the shared breakpoint budget with more long messages than available slots.
	const turns = Array.from({ length: 5 }, (_, i) => message(i % 2 ? Assistant : User, String(i).repeat(1200)));
	async function request(tools) {
		const session = await host.openProvider({ workspace, key, baseUrl });
		try {
			const selected = session.models.find((m) => m.id === model.id);
			assert.ok(selected);
			const before = sent.length;
			await session.provider.provideLanguageModelChatResponse(
				selected,
				[...instructions.map((text) => message(System, text)), ...turns],
				{ modelOptions: { _conversationId: "prefix-test" }, tools, toolMode: host.LanguageModelChatToolMode.Auto },
				{ report() {} },
				session.token
			);
			assert.equal(sent.length, before + 1);
			assert.equal(sent.at(-1).model, model.id);
			return sent.at(-1);
		} finally {
			session.dispose();
		}
	}

	const first = await request([read, list]);
	const reloaded = await request([list, read]);
	await t.test("both system messages survive in order with an ephemeral breakpoint", () => {
		for (const body of [first, reloaded]) {
			assert.ok(Array.isArray(body.system), "missing top-level system blocks");
			assert.deepEqual(
				body.system.flatMap((block) => block.text.split(/\n+/)),
				instructions
			);
			assert.equal(body.system.at(-1).cache_control?.type, "ephemeral");
			assert.deepEqual(
				body.messages.map((m) => [m.role, m.content.map((block) => block.text)]),
				turns.map((m) => [m.role === User ? "user" : "assistant", [m.content[0].value]])
			);
			const blocks = [body, ...body.tools, ...body.system, ...body.messages.flatMap((m) => m.content)];
			assert.deepEqual(
				blocks.filter((block) => block.cache_control),
				[body.tools.at(-1), body.system.at(-1), body.messages[2].content[0], body.messages[4].content[0]]
			);
		}
		assert.deepEqual(reloaded.system, first.system);
	});
	await t.test("reordering tools preserves their serialized definitions", () => {
		assert.deepEqual(first.tools.map((tool) => tool.name), [list.name, read.name]);
		assert.equal(first.tools.at(-1).cache_control?.type, "ephemeral");
		for (const tool of [read, list]) {
			const actual = first.tools.find((item) => item.name === tool.name);
			assert.equal(actual.description, tool.description);
			assert.deepEqual(actual.input_schema, tool.inputSchema);
		}
		assert.equal(JSON.stringify(reloaded.tools), JSON.stringify(first.tools));
	});
	await t.test("a changed tool description reaches the wire", async () => {
		const description = "Read one record including its revision.";
		const changed = await request([list, { ...read, description }]);
		assert.equal(changed.tools.find((tool) => tool.name === read.name).description, description);
	});
});
