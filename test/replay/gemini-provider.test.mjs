// Offline contract checks. Exercise the compiled provider, including discovery,
// model selection, JSON serialization and the actual request path. The fixture
// for Neon describes its protocol only. It is not evidence of live access.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import host from "./provider.cjs";

const standard = ["low", "medium", "high"];
const minimal = ["minimal", ...standard];
const extended = [...standard, "xhigh"];
const contracts = [
	{ id: "gemini-3.1-flash-lite-preview", levels: minimal, output: 32768, tools: true, images: true },
	{ id: "gemini-3.5-flash", levels: minimal, output: 32768, tools: true, images: true },
	{ id: "gemini-3.5-flash-lite", levels: minimal, output: 32768, tools: true, images: true },
	{ id: "gemini-3.8-flash", levels: standard, output: 32768, tools: true, images: true },
	{ id: "gemini-4-argon", levels: standard, auto: "MEDIUM", output: 65536, tools: true, images: false },
	{ id: "gemini-4-hydrogen", levels: extended, auto: "HIGH", output: 65536, tools: true, images: true },
	{ id: "gemini-4-neon", levels: extended, auto: "HIGH", output: 65536, tools: false, images: false },
];
const read = {
	name: "read_marker",
	description: "Read one synthetic marker.",
	inputSchema: {
		type: "object",
		properties: { record: { type: "integer", minimum: 1 } },
		required: ["record"],
		additionalProperties: false,
	},
};
const base = "https://cloud.infini-ai.com/maas";
const text = (value) => new host.LanguageModelTextPart(value);
const user = (value) => ({ role: host.LanguageModelChatMessageRole.User, content: [text(value)] });
const reply = [{ text: "OK", thoughtSignature: "c2lnbmVk" }];

test("native Gemini provider contracts with default cloud settings", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-provider-"));
	t.after(() => rm(workspace, { force: true, recursive: true }));
	const apiKey = randomUUID();
	// Discard the shared harness's loopback overrides. All fetches, including
	// discovery, end in the local mock below. No key or live server is needed.
	t.mock.method(host.workspace, "getConfiguration", () => ({
		get: (key, fallback) => (key === "retry" ? { enabled: false } : fallback),
		inspect: () => undefined,
	}));
	const sent = [],
		discovered = [];
	let response;
	t.mock.method(globalThis, "fetch", async (url, options = {}) => {
		const headers = new Headers(options.headers);
		if ((options.method ?? "GET") === "GET") {
			discovered.push({ url: String(url), auth: headers.get("authorization") });
			return Response.json({
				object: "list",
				data: contracts.map(({ id }) => ({
					id,
					object: "model",
					model_type: "多模态模型",
					context_length: 1048576,
					// Deliberately larger than the ordinary native output ceiling.
					max_output_length: 131072,
				})),
			});
		}
		sent.push({
			url: String(url),
			method: options.method,
			redirect: options.redirect,
			headers,
			body: JSON.parse(options.body),
		});
		const candidate = { content: { role: "model", parts: response }, finishReason: "STOP" };
		return new Response("data: " + JSON.stringify({ candidates: [candidate] }) + "\n\n", {
			headers: { "content-type": "text/event-stream" },
		});
	});
	const { provider, models, token, dispose } = await host.openProvider({
		baseUrl: "http://127.0.0.1:1",
		workspace,
		key: randomBytes(32),
		apiKey,
	});
	t.after(dispose);
	const rows = await provider.getModelDescriptions(false, token);
	assert.deepEqual(discovered, [{ url: base + "/v1/models", auth: "Bearer " + apiKey }]);
	const groupSession = randomUUID();
	const sessions = new Set();
	for (const { id, levels, auto, output, tools, images } of contracts) {
		await t.test(id, async (t) => {
			const model = models.find((m) => m.id === id);
			const row = rows.find((m) => m.id === id);
			assert.ok(model && row, "model missing from discovery");
			let session;
			const assertPost = (before, isChat) => {
				assert.equal(sent.length, before + 1, "expected exactly one POST");
				const { url, method, redirect, headers, body } = sent.at(-1);
				assert.equal(url, base + "/v1beta/models/" + id + ":streamGenerateContent?alt=sse");
				assert.equal(method, "POST");
				assert.equal(redirect, "error");
				if (isChat) {
					const current = headers.get("session-id");
					assert.match(current, /^[0-9a-f]{32}$/);
					session ??= current;
				}
				assert.deepEqual(Object.fromEntries(headers), {
					authorization: "Bearer " + apiKey,
					"content-type": "application/json",
					...(isChat && { "session-id": session }),
					"user-agent": "genstudio-replay-test",
				});
				return body;
			};
			const send = async ({ options = {}, messages = [user("Reply OK")], parts = reply } = {}) => {
				response = parts;
				const visible = [];
				const before = sent.length;
				await provider.provideLanguageModelChatResponse(
					model,
					messages,
					{ modelOptions: { _conversationId: groupSession }, ...options },
					{ report: (part) => visible.push(part) },
					token
				);
				return { body: assertPost(before, true), visible };
			};
			await t.test("picker and automatic route", () => {
				assert.equal(row.transport, "vertex");
				assert.equal(row.defaultTransport, "vertex");
				assert.equal(row.endpointKind, "generateContent");
				assert.notEqual(row.routeSource, "user");
				assert.equal(model.isBYOK, tools);
				assert.equal(row.toolCalling, tools);
				assert.equal(row.imageInput, images);
				assert.deepEqual(model.capabilities, { toolCalling: tools, imageInput: images });
				assert.equal(model.maxOutputTokens, output);
				assert.equal(model.maxInputTokens + model.maxOutputTokens, 1048576);
				const schema = model.configurationSchema.properties;
				assert.deepEqual(schema.reasoningEffort.enum, ["unset", ...levels]);
				assert.equal(schema.reasoningEffort.default, "unset");
				assert.equal(schema.maxOutputTokens.maximum, 65536);
				assert.ok(schema.maxOutputTokens.enum.includes(65536));
			});
			await t.test("connection check uses automatic effort but no tools or session", async () => {
				response = reply;
				const before = sent.length;
				assert.equal(await provider.testRoute(row, token), 200);
				assert.deepEqual(assertPost(before, false), {
					contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
					generationConfig: {
						maxOutputTokens: 512,
						...(auto && { thinkingConfig: { thinkingLevel: auto } }),
					},
				});
			});
			await t.test("automatic, explicit and unsupported effort levels", async () => {
				for (const effort of [undefined, "unset", "minimal", ...standard, "xhigh", "max", "none"]) {
					const options = effort === undefined ? {} : { modelConfiguration: { reasoningEffort: effort } };
					const { body, visible } = await send({ options });
					const level = levels.includes(effort) ? effort.toUpperCase() : auto;
					assert.deepEqual(
						body,
						{
							contents: [{ role: "user", parts: [{ text: "Reply OK" }] }],
							generationConfig: {
								maxOutputTokens: output,
								thinkingConfig: {
									includeThoughts: true,
									...(level && { thinkingLevel: level }),
								},
							},
						},
						effort ?? "default"
					);
					assert.deepEqual(visible, [text("OK")]);
				}
			});
			await t.test("ordinary output caps, including stale selections", async () => {
				for (const limit of [0, 4096, 65536, 65537, 131072]) {
					const { body } = await send({ options: { modelConfiguration: { maxOutputTokens: limit } } });
					const actual = body.generationConfig.maxOutputTokens;
					if (limit > 65536) assert.ok(actual === output || actual === 65536, "oversized ordinary output");
					else assert.equal(actual, limit || output);
				}
			});
			await t.test("image eligibility and position in a mixed prompt", async () => {
				const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
				const image = Object.assign(new host.LanguageModelDataPart(), {
					mimeType: "image/png",
					data: Buffer.from(data, "base64"),
				});
				const prompt = user("Before");
				prompt.content.push(image, text("After"));
				if (!images) {
					const before = sent.length;
					await assert.rejects(send({ messages: [prompt] }), /image/i);
					assert.equal(sent.length, before, "unsupported images must not reach the network");
					return;
				}
				const { body } = await send({ messages: [prompt] });
				assert.deepEqual(body.contents, [
					{
						role: "user",
						parts: [{ text: "Before" }, { inlineData: { mimeType: "image/png", data } }, { text: "After" }],
					},
				]);
			});
			await t.test("tool eligibility and native signature replay", async () => {
				const first = user("Reply with the acknowledgement");
				const prior = await send({ messages: [first] });
				const messages = [
					first,
					{ role: host.LanguageModelChatMessageRole.Assistant, content: prior.visible },
					user("Read record 1"),
				];
				const options = { tools: [read], toolMode: host.LanguageModelChatToolMode.Required };
				if (!tools) {
					const before = sent.length;
					await assert.rejects(send({ options, messages }), /Tool calling is unavailable/);
					assert.equal(sent.length, before);
					const { body } = await send({
						messages,
						options: { ...options, toolMode: host.LanguageModelChatToolMode.Auto },
					});
					assert.equal(body.tools, undefined);
					assert.equal(body.toolConfig, undefined);
					return;
				}
				const call = {
					functionCall: { name: read.name, id: "native", args: { record: 1 } },
					thoughtSignature: "Y2FsbA==",
				};
				const { body, visible } = await send({ messages, options, parts: [call] });
				assert.deepEqual(body.contents[1], { role: "model", parts: reply });
				assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: "ANY" } });
				assert.deepEqual(body.tools, [
					{
						functionDeclarations: [
							{ name: read.name, description: read.description, parametersJsonSchema: read.inputSchema },
						],
					},
				]);
				assert.equal(visible.length, 1);
				assert.ok(visible[0] instanceof host.LanguageModelToolCallPart);
				const result = new host.LanguageModelToolResultPart(visible[0].callId, [text("marker")]);
				const next = await send({
					messages: [
						...messages,
						{ role: host.LanguageModelChatMessageRole.Assistant, content: visible },
						{ role: host.LanguageModelChatMessageRole.User, content: [result] },
					],
					options: { ...options, toolMode: host.LanguageModelChatToolMode.Auto },
				});
				assert.deepEqual(next.body.toolConfig, { functionCallingConfig: { mode: "AUTO" } });
				assert.deepEqual(next.body.contents, [
					...body.contents,
					{ role: "model", parts: [call] },
					{
						role: "user",
						parts: [
							{ functionResponse: { name: read.name, id: "native", response: { name: read.name, content: "marker" } } },
						],
					},
				]);
			});
			assert.ok(session && !sessions.has(session), "session IDs must be scoped by model");
			sessions.add(session);
		});
	}
});
