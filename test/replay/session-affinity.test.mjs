import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import host from "./provider.cjs";

const routes = {
	"kimi-k3": "chat/completions",
	"glm-5.4": "messages",
	"gpt-6.2-sol": "responses",
	"example-reasoner": "responses",
};
const models = Object.keys(routes).map((id) => ({
	id,
	object: "model",
	model_type: "大语言模型",
	...(id === "example-reasoner" && { supported_protocols: ["responses"] }),
}));

function fixture(model) {
	const reply = { turn: 1, answer: "OK" };
	if (routes[model] === "messages") return messagesFixture(reply);
	if (routes[model] === "chat/completions") return chatFixture(reply);
	const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply.answer }] }];
	const event = { type: "response.completed", response: { status: "completed", model, output } };
	return "data: " + JSON.stringify(event) + "\n\n";
}

test("cloud requests isolate anonymous affinity by conversation and model across provider reloads", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-affinity-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const key = randomBytes(32);
	// Resolve the actual cloud defaults, intercepting both discovery and inference before any network I/O.
	t.mock.method(host.workspace, "getConfiguration", () => ({ get: (_, fallback) => fallback, inspect: () => ({}) }));
	const requests = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const headers = new Headers(init.headers);
		if (init.method === "GET") {
			assert.equal(headers.has("session-id"), false);
			return Response.json({ object: "list", data: models });
		}
		const body = JSON.parse(init.body);
		assert.equal(url, "https://cloud.infini-ai.com/maas/v1/" + routes[body.model]);
		assert.doesNotMatch(JSON.stringify([...headers]) + init.body, /private-session-/);
		requests.push({ model: body.model, session: headers.get("session-id"), cache: body.prompt_cache_key });
		return new Response(fixture(body.model), {
			headers: { "Content-Type": "text/event-stream", "session-id": "ignored" },
		});
	});

	async function run(conversationId, apiKey = "test-account") {
		const session = await host.openProvider({ workspace, key, apiKey, baseUrl: "http://127.0.0.1:1" });
		const start = requests.length;
		try {
			for (const id of Object.keys(routes)) {
				await session.provider.provideLanguageModelChatResponse(
					session.models.find((m) => m.id === id),
					[{ role: 1, content: [new host.LanguageModelTextPart("Reply OK")] }],
					{ modelOptions: { _conversationId: conversationId }, tools: [], toolMode: 1 },
					{ report() {} },
					session.token
				);
			}
			const batch = requests.slice(start);
			assert.deepEqual(
				batch.map((request) => request.model),
				Object.keys(routes)
			);
			return batch;
		} finally {
			session.dispose();
		}
	}

	const first = await run("private-session-a");
	assert.deepEqual(await run("private-session-a"), first);
	const second = await run("private-session-b");
	const otherAccount = await run("private-session-a", "different-account");
	const ids = new Set();
	for (const { model, session, cache } of [...first, ...second, ...otherAccount]) {
		assert.match(session, /^[a-f0-9]{32}$/);
		ids.add(session);
		if (model === "gpt-6.2-sol") {
			assert.match(cache, /^[a-f0-9]{32}$/);
			ids.add(cache);
		} else assert.equal(cache, undefined);
	}
	// Each account/conversation yields four distinct session headers and one independent GPT key.
	assert.equal(ids.size, 3 * (models.length + 1));
	for (const { session, cache } of await run(undefined)) {
		assert.equal(session, null);
		assert.equal(cache, undefined);
	}
});
