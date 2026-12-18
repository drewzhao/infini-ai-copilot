import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import { catalog } from "./mock-server/index.mjs";
import host from "./provider.cjs";

const require = createRequire(import.meta.url);
const modelId = "kimi-k3";
const primary = "https://primary.invalid/maas";
const extra = "https://extra.invalid/enterprise/maas";

// Use the production provider, credential binding, discovery and replay store.
// Only the VS Code host, SecretStorage and fetch boundary are synthetic.
async function fixture(t, discovery = catalog([modelId])) {
	const hook = registerHooks({
		resolve(specifier, context, next) {
			return specifier === "vscode"
				? { shortCircuit: true, url: new URL("./provider.cjs", import.meta.url).href }
				: next(specifier, context);
		},
	});
	t.after(() => hook.deregister());
	const { GenStudioChatModelProvider } = require("../../out/provider");
	const { Deployments, deployment } = require("../../out/deployments");
	const { MemoryThinkingReplayStorage, thinkingReplayStore } = require("../../out/thinkingReplayStore");
	await thinkingReplayStore.initialize(new MemoryThinkingReplayStorage());
	const secrets = new Map();
	const deployments = new Deployments({
		get: async (k) => secrets.get(k),
		store: async (k, v) => secrets.set(k, v),
		delete: async (k) => secrets.delete(k),
	});
	const config = { gatewayUrl: primary, retry: { enabled: false } };
	t.mock.method(host.workspace, "getConfiguration", (section) => ({
		get: (key, fallback) => (section === "genstudio" ? config[key] : undefined) ?? fallback,
		inspect: (key) => ({ globalValue: section === "genstudio" ? config[key] : undefined }),
	}));
	const requests = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const auth = new Headers(init.headers).get("authorization");
		const body = init.body ? JSON.parse(init.body) : undefined;
		requests.push({ url: String(url), auth, body });
		if (auth === "Bearer revoked" || (init.method === "POST" && auth === "Bearer discovery-only")) {
			return new Response("Unauthorized", { status: 401 });
		}
		if (init.method === "GET") return Response.json(discovery);
		assert.equal(init.method, "POST");
		const reply = { turn: requests.length, answer: "OK" };
		let sse;
		if (String(url).endsWith("/responses")) {
			const output = [
				{
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: reply.answer }],
				},
			];
			sse = [
				{ type: "response.created" },
				{ type: "response.output_text.delta", delta: reply.answer },
				{ type: "response.completed", response: { status: "completed", model: modelId, output } },
			]
				.map((event) => "data: " + JSON.stringify(event) + "\n\n")
				.join("");
		} else sse = String(url).endsWith("/messages") ? messagesFixture(reply) : chatFixture(reply);
		return new Response(sse, {
			headers: { "Content-Type": "text/event-stream" },
		});
	});
	const provider = new GenStudioChatModelProvider(
		"profiles-test",
		{ show() {}, hide() {} },
		{ appendLine() {} },
		deployments
	);
	t.after(() => provider.dispose());
	const token = host.CancellationToken.None;
	const list = (configuration) => provider.provideLanguageModelChatInformation({ silent: true, configuration }, token);
	async function discover(configuration, count = 1) {
		for (let i = 0; i < 20; i++) {
			const models = await list(configuration);
			if (models.length === count) return models;
			// Model discovery is deliberately asynchronous in the extension host.
			await setImmediate();
		}
		assert.fail("Expected the provider to discover " + count + " model(s)");
	}
	const part = (role, value) => ({ role, content: [new host.LanguageModelTextPart(value)] });
	async function send(model, resume = false) {
		const history = [part(1, "Say OK")];
		if (resume) history.push(part(2, "OK"), part(1, "Repeat"));
		const output = [];
		await provider.provideLanguageModelChatResponse(
			model,
			history,
			{
				modelOptions: { _conversationId: "identical-conversation" },
				tools: [],
				toolMode: host.LanguageModelChatToolMode.Auto,
			},
			{ report: (p) => output.push(p.value) },
			token
		);
		assert.equal(output.join(""), "OK");
		const { body } = requests.at(-1);
		assert.equal(body.model, modelId);
		return body.messages?.find((message) => message.role === "assistant")?.reasoning_content;
	}
	return { deployments, deployment, provider, requests, list, discover, send };
}

test("the picker distinguishes the same model on two gateways, each POST uses its original model ID and own key", async (t) => {
	const { deployments, deployment, requests, discover, send } = await fixture(t);
	const privateGroup = deployment("Private", extra + "/v1", "private-key");
	await deployments.save(privateGroup);
	const [other] = await discover();
	const [standard] = await discover({ apiKey: "primary-key" });
	assert.doesNotMatch(JSON.stringify([standard, other]), /primary-key|private-key/);
	assert.equal(standard.id, modelId);
	assert.equal(other.id, "gs-" + privateGroup.profile.id + "/" + modelId);
	assert.match(other.name, /Private/);
	await send(other);
	await send(standard);
	assert.deepEqual(
		requests.map(({ url, auth }) => [url, auth]),
		[
			[extra + "/v1/models", "Bearer private-key"],
			[primary + "/v1/models", "Bearer primary-key"],
			[extra + "/v1/chat/completions", "Bearer private-key"],
			[primary + "/v1/chat/completions", "Bearer primary-key"],
		]
	);
});

test("identical visible histories cannot share reasoning across accounts or deployments, even on one gateway", async (t) => {
	const { deployments, deployment, discover, send } = await fixture(t);
	// Vary only the deployment ID, then only the credential. A positive control
	// ensures an empty replay store cannot make the isolation checks pass.
	await deployments.save(deployment("Mirror", primary, "same-key"));
	const [mirror] = await discover();
	const [first] = await discover({ apiKey: "same-key" });
	const [second] = await discover({ apiKey: "different-key" });
	await send(first);
	const original = await send(first, true);
	assert.match(original, /^synthetic /);
	assert.equal(await send(mirror, true), undefined);
	assert.equal(await send(second, true), undefined);
	assert.equal(await send(first, true), original);
	await send(mirror);
	const isolated = await send(mirror, true);
	assert.match(isolated, /^synthetic /);
	assert.notEqual(isolated, original);
	assert.equal(await send(first, true), original);
});

test("a rejected or missing deployment secret never falls back to a primary credential", async (t) => {
	const { deployments, deployment, requests, discover, list } = await fixture(t);
	await discover({ apiKey: "primary-key" });
	await deployments.save(deployment("Revoked", extra, "revoked"));
	await list();
	await setImmediate();
	assert.deepEqual(await list(), []);
	await assert.rejects(list({ apiKey: "" }), /no API key/);
	assert.deepEqual(
		requests.map(({ url, auth }) => [url, auth]),
		[
			[primary + "/v1/models", "Bearer primary-key"],
			[extra + "/v1/models", "Bearer revoked"],
		]
	);
});

test("a deployment HTTP 401 ends the chat request without trying another credential or gateway", async (t) => {
	const { deployments, deployment, requests, discover, send } = await fixture(t);
	await deployments.save(deployment("Restricted", extra, "discovery-only"));
	const [selected] = await discover();
	await discover({ apiKey: "primary-key" });
	const before = requests.length;
	await assert.rejects(send(selected), { status: 401 });
	assert.deepEqual(
		requests.slice(before).map(({ url, auth }) => [url, auth]),
		[[extra + "/v1/chat/completions", "Bearer discovery-only"]]
	);
});

test("deleting a deployment blocks requests from an existing selection before any network access", async (t) => {
	const { deployments, deployment, provider, requests, discover, list, send } = await fixture(t);
	const group = deployment("Private", extra, "private-key");
	await deployments.save(group);
	const [selected] = await discover();
	await discover({ apiKey: "primary-key" });
	await send(selected);
	const before = requests.length;
	await deployments.remove(group);
	await assert.rejects(send(selected), /deployment changed/i);
	provider.invalidateDeployments();
	assert.deepEqual(await list(), []);
	await assert.rejects(send(selected), /deployment changed|no longer bound/i);
	assert.equal(requests.length, before);
});

test("a deployment can override a partial Messages declaration with Responses, then reset to Messages", async (t) => {
	const discovery = catalog([modelId]);
	discovery.data[0].supported_protocols = ["messages"];
	discovery.data[0].protocol_capabilities = { messages: { tool_calling: true, reasoning: true } };
	const { deployments, deployment, provider, requests, discover, send } = await fixture(t, discovery);
	const group = deployment("Private", extra, "private-key");
	await deployments.save(group);
	const [initial] = await discover();
	assert.equal(initial.capabilities.toolCalling, true);
	await send(initial);

	async function changeRoute(oldSelection, transport) {
		const before = requests.length;
		await deployments.switchProtocol(group.profile.id, modelId, transport);
		provider.invalidateDeployments();
		await assert.rejects(send(oldSelection), /deployment changed|no longer bound/i);
		assert.equal(requests.length, before);
		const [current] = await discover();
		assert.equal(current.id, initial.id);
		return current;
	}
	const switched = await changeRoute(initial, "responses");
	// The server only promises tool support for Messages. Switching protocols
	// must neither assume this capability nor reject an unlisted protocol.
	assert.equal(switched.capabilities.toolCalling, false);
	await send(switched);
	const { body } = requests.at(-1);
	assert.equal(body.stream, true);
	assert.equal(body.messages, undefined);
	assert.equal(body.input[0].role, "user");
	const [standard] = await discover({ apiKey: "primary-key" });
	await send(standard);
	const reset = await changeRoute(switched);
	assert.equal(reset.capabilities.toolCalling, true);
	await send(reset);
	assert.deepEqual(
		requests.filter(({ body }) => body).map(({ url, auth }) => [url, auth]),
		[
			[extra + "/v1/messages", "Bearer private-key"],
			[extra + "/v1/responses", "Bearer private-key"],
			[primary + "/v1/messages", "Bearer primary-key"],
			[extra + "/v1/messages", "Bearer private-key"],
		]
	);
});
