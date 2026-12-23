import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import host from "./provider.cjs";

const { System, User, Assistant } = host.LanguageModelChatMessageRole;
const message = (role, value) => ({ role, content: [new host.LanguageModelTextPart(value)] });
const tools = [{ name: "read_marker", description: "Read a marker", inputSchema: { type: "object", properties: {} } }];

function response(turn, read, thinking) {
	const usage = { input_tokens: 30, cache_read_input_tokens: read };
	return messagesFixture({ turn, answer: "Ready.", empty: !thinking }).replace(
		'"role":"assistant"',
		'"role":"assistant","usage":' + JSON.stringify(usage)
	);
}

test("Messages cache baselines follow the selected route and survive reopening each model", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-messages-cache-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const key = randomBytes(32);
	const chat = randomUUID();
	// These two normally use Chat Completions. Route only these through Messages.
	const overrides = ["kimi-k3", "deepseek-v4.1-flash-1214"];
	const ids = ["glm-5.4", "minimax-m4", ...overrides];
	const config = {
		claudePromptCacheTtl: "1h",
		modelRoutes: overrides.map((pattern) => ({ pattern, transport: "anthropic" })),
		toolCallingModels: ["deepseek-v4.1-flash-1214"],
		retry: { enabled: false },
	};
	t.mock.method(host.workspace, "getConfiguration", (section) => ({
		get: (name, fallback) => (section === "genstudio" ? config[name] : undefined) ?? fallback,
		inspect: (name) => ({ globalValue: section === "genstudio" ? config[name] : undefined }),
	}));
	let reply;
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (init.method === "GET")
			return Response.json({
				object: "list",
				data: ids.map((id) => ({ id, object: "model", model_type: "大语言模型" })),
			});
		assert.equal(url, "https://cloud.infini-ai.com/maas/v1/messages");
		assert.equal(new Headers(init.headers).get("anthropic-beta"), null);
		sent.push(JSON.parse(init.body));
		return new Response(reply, { headers: { "Content-Type": "text/event-stream" } });
	});
	async function request(id, history, stream) {
		reply = stream;
		const session = await host.openProvider({ baseUrl: "http://127.0.0.1:1", workspace, key, diagnostics: true });
		try {
			const parts = [];
			const before = sent.length;
			await session.provider.provideLanguageModelChatResponse(
				session.models.find((m) => m.id === id),
				history,
				{ modelOptions: { _conversationId: chat }, tools, toolMode: host.LanguageModelChatToolMode.Auto },
				{ report: (p) => parts.push(p) },
				session.token
			);
			assert.equal(sent.length, before + 1);
			const body = sent.at(-1);
			assert.equal(body.model, id);
			const record = (await session.provider.getRequestHistory()).recent[0];
			assert.equal(record.requestedCacheTtl, undefined, id);
			assert.deepEqual(record.cacheRequest, {
				sessionIdHeader: "present",
				metadataUserId: "absent",
				breakpoints: ["system", "user"],
			});
			return { body, parts, cache: record.promptCache };
		} finally {
			session.dispose();
		}
	}

	for (const id of ids) {
		const history = [message(System, "Check the marker."), message(User, "Ready?")];
		const glm = id === "glm-5.4";
		const first = await request(id, history, response(1, 0, glm));
		assert.deepEqual(first.cache, { comparison: "no_baseline", read: "zero" }, id);
		history.push({ role: Assistant, content: first.parts }, message(User, "Continue."));
		const next = await request(id, history, response(2, 4096, false));
		assert.equal(next.cache.comparison, "compared", id);
		assert.equal(next.cache.read, "hit", id);
		assert.equal(next.cache.history, "appended", id);
		assert.equal(next.cache.systemChanged, false, id);
		assert.equal(next.cache.toolsChanged, false, id);

		// Observing the prefix must not opt non-Claude models into Claude's breakpoint or replay policy.
		assert.equal(next.body.tools[0].cache_control, undefined, id);
		assert.deepEqual(next.body.system.at(-1).cache_control, { type: "ephemeral" }, id);
		assert.deepEqual(next.body.messages[0].content[0].cache_control, { type: "ephemeral" }, id);
		assert.equal(next.body.messages.at(-1).content[0].cache_control, undefined, id);
		if (glm) assert.equal(next.body.messages[1].content[0].thinking, "synthetic 1 推理 ");
		const repeat = await request(id, history, response(3, undefined, false));
		assert.equal(repeat.cache.read, "unknown", id);
		assert.equal(repeat.cache.history, "unchanged", id);
	}
});
