import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { cloudChatModels } from "./mock-server/index.mjs";
import host from "./provider.cjs";

const { User, Assistant } = host.LanguageModelChatMessageRole;
const message = (role, value) => ({ role, content: [new host.LanguageModelTextPart(value)] });

for (const id of cloudChatModels) {
	test(id + " defaults to Chat thinking and honors opt-out with replayable history", async (t) => {
		const workspace = await mkdtemp(join(tmpdir(), "genstudio-cloud-chat-"));
		t.after(() => rm(workspace, { recursive: true, force: true }));
		// No advertised protocols, capability flags, host thinking hint or user settings.
		t.mock.method(host.workspace, "getConfiguration", () => ({
			get: (_, fallback) => fallback,
			inspect: () => ({}),
		}));
		const sent = [];
		t.mock.method(globalThis, "fetch", async (url, init) => {
			if (init.method === "GET")
				return Response.json({ object: "list", data: [{ id, object: "model", model_type: "大语言模型" }] });
			assert.equal(url, "https://cloud.infini-ai.com/maas/v1/chat/completions");
			sent.push(JSON.parse(init.body));
			const sse = chatFixture({ turn: sent.length, answer: "OK", empty: sent.length === 3 });
			return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
		});
		const session = await host.openProvider({ baseUrl: "http://127.0.0.1:1", workspace, key: randomBytes(32) });
		t.after(() => session.dispose());
		const model = session.models.find((m) => m.id === id);
		assert.equal(model?.capabilities.toolCalling, true);
		const modelOptions = { _conversationId: randomUUID() };
		const history = [];
		async function request(prompt, modelConfiguration) {
			const turn = sent.length + 1;
			history.push(message(User, prompt));
			await session.provider.provideLanguageModelChatResponse(
				model,
				history,
				{ modelOptions, modelConfiguration, tools: [], toolMode: host.LanguageModelChatToolMode.Auto },
				{ report() {} },
				session.token
			);
			history.push(message(Assistant, "OK"));
			assert.equal(sent.length, turn);
			const body = sent.at(-1);
			assert.equal(body.model, id);
			if (id === "qwen4-max") {
				assert.equal(body.enable_thinking, modelConfiguration?.thinkingMode !== "disabled");
				assert.equal(body.preserve_thinking, body.enable_thinking ? true : undefined);
				assert.equal(body.thinking, undefined);
			} else {
				assert.deepEqual(body.thinking, { type: modelConfiguration?.thinkingMode ?? "enabled" });
				assert.equal(body.enable_thinking, undefined);
			}
			return body;
		}

		await request("Start.");
		const replayed = await request("Continue.");
		assert.equal(replayed.messages[1].reasoning_content, "synthetic 1 推理 ");
		const disabled = await request("Stop thinking.", { thinkingMode: "disabled" });
		assert.equal(disabled.reasoning_effort, undefined);
		assert.equal(disabled.messages.filter((m) => m.role === "assistant").length, 2);
		assert.ok(disabled.messages.every((m) => !("reasoning_content" in m) && !("reasoning_details" in m)));

		// Re-enabling must keep the observed gap even though all three replies have identical visible text.
		const resumed = await request("Resume.");
		assert.deepEqual(
			resumed.messages.filter((m) => m.role === "assistant").map((m) => m.reasoning_content),
			["synthetic 1 推理 ", "synthetic 2 推理 ", undefined]
		);
	});
}

test("an upgrade changes only confirmed cloud models and keeps the picker, diagnostics and wire in sync", async (t) => {
	const { LegacyThinking } = await import("../../out/legacyThinking.js");
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-upgrade-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const id = "deepseek-v4.1-flash";
	const hidden = "deepseek-v4-pro";
	const denied = "deepseek-v4-pro-0813";
	const guarded = "deepseek-v4-flash-0731";
	const legacy = { globalValue: ["deepseek-v4*"] };
	const current = {};
	const inspect = (brand) => (brand === "genstudio" ? current : legacy);
	t.mock.method(host.workspace, "getConfiguration", (brand) => ({
		get: (_, fallback) => fallback,
		inspect: (key) =>
			key === "disableThinkingForModels" ? inspect(brand) : key === "hiddenModels" ? { globalValue: [hidden] } : {},
	}));
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (init.method === "GET")
			return Response.json({
				object: "list",
				data: [id, hidden, denied, guarded].map((name) => ({
					id: name,
					object: "model",
					model_type: "大语言模型",
					...(name === denied && { protocol_capabilities: { "chat-completions": { reasoning: false } } }),
				})),
			});
		assert.equal(url, "https://cloud.infini-ai.com/maas/v1/chat/completions");
		sent.push(JSON.parse(init.body));
		return new Response(chatFixture({ turn: sent.length, answer: "OK" }), {
			headers: { "Content-Type": "text/event-stream" },
		});
	});
	const previews = [];
	let saved;
	const approval = Promise.withResolvers();
	const restored = Promise.withResolvers();
	const review = new LegacyThinking(
		{
			get: () => saved,
			update: async (_, value) => {
				saved = value;
			},
		},
		{
			inspect,
			confirm: async (source, models) => {
				previews.push({ source, models });
				return approval.promise;
			},
			restored() {
				session.provider.rebuildCachedModelMetadata();
				restored.resolve();
			},
			failed() {
				restored.reject(Error("restore failed"));
			},
		}
	);
	const session = await host.openProvider({
		baseUrl: "http://127.0.0.1:1",
		workspace,
		key: randomBytes(32),
		legacyThinking: review,
	});
	t.after(() => session.dispose());
	const { provider, token } = session;
	assert.deepEqual(previews, [{ source: "infiniai.disableThinkingForModels", models: [id] }]);
	const select = async () =>
		(
			await provider.provideLanguageModelChatInformation(
				{ silent: true, configuration: { apiKey: "local-replay-only" } },
				token
			)
		).find((m) => m.id === id);
	async function request(mode, expected, source) {
		const model = await select();
		const props = model.configurationSchema.properties;
		const locked = source === "infiniai" || source === "genstudio";
		assert.equal(!!props.thinkingMode?.enum.includes("enabled"), !locked);
		assert.equal(!!props.reasoningEffort, !locked);
		if (locked) assert.ok(model.tooltip.includes(source + ".disableThinkingForModels"));
		await provider.provideLanguageModelChatResponse(
			model,
			[message(User, "Start.")],
			{
				modelOptions: { _conversationId: randomUUID() },
				modelConfiguration: { thinkingMode: mode, reasoningEffort: "high" },
				tools: [],
				toolMode: host.LanguageModelChatToolMode.Auto,
			},
			{ report() {} },
			token
		);
		const body = sent.at(-1);
		assert.deepEqual(body.thinking, { type: expected });
		if (expected === "disabled") assert.equal(body.reasoning_effort, undefined);
		const d = provider.getRecentRequests().recent[0].thinking;
		assert.equal(d.source, source);
		assert.equal(d.effective, expected);
		if (locked) assert.equal(d.pattern, "deepseek-v4*");
	}
	await request("enabled", "disabled", "infiniai");
	approval.resolve(true);
	await restored.promise;
	await request(undefined, "enabled", "restored");
	await request("disabled", "disabled", "picker");
	current.workspaceValue = ["deepseek-v4*"];
	review.reload();
	provider.rebuildCachedModelMetadata();
	await request("enabled", "disabled", "genstudio");
	assert.equal(provider.getRecentRequests().recent[0].thinking.scope, "workspace");
	assert.equal(previews.length, 1);
	assert.deepEqual(legacy.globalValue, ["deepseek-v4*"]);
});
