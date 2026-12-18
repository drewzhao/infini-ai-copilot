import assert from "assert/strict";
import { makeProfile, type ProviderProfile } from "./providerProfile";
import type { ModelTransport } from "./types";

const Module = require("module") as any;

describe("Test Model Connection", () => {
	const originalLoad = Module._load;
	const originalFetch = globalThis.fetch;
	const saved = new Map<string, NodeModule | undefined>();
	afterEach(() => {
		globalThis.fetch = originalFetch;
		Module._load = originalLoad;
		for (const [id, previous] of saved) {
			if (previous) require.cache[id] = previous;
			else delete require.cache[id];
		}
		saved.clear();
	});

	function fixture() {
		const settings: Record<string, unknown> = { gatewayUrl: "https://example.test/maas" };
		const sent: { url: string; headers: Headers; body: any; redirect?: RequestRedirect }[] = [];
		const ui = {
			picks: [] as { label: string; description: string }[],
			pickIndex: 0,
			approve: true,
			onConfirm: () => {},
			modals: [] as string[],
			warnings: [] as string[],
			errors: [] as string[],
			info: [] as string[],
			commands: [] as string[],
			progress: [] as { cancellable: boolean }[],
		};
		const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
		const vscode = {
			CancellationError: class extends Error {},
			LanguageModelTextPart: class {},
			LanguageModelToolCallPart: class {},
			EventEmitter: class {
				fire() {}
				dispose() {}
			},
			CancellationTokenSource: class {
				token = token;
				dispose() {}
			},
			ProgressLocation: { Notification: 15 },
			l10n: {
				t: (template: string, ...args: unknown[]) => template.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])),
			},
			workspace: { getConfiguration: () => ({ inspect: (key: string) => ({ globalValue: settings[key] }) }) },
			commands: { executeCommand: (id: string) => ui.commands.push(id) },
			window: {
				showQuickPick: (picks: typeof ui.picks) => {
					ui.picks = picks;
					return picks[ui.pickIndex];
				},
				showWarningMessage: (message: string, options: any, confirm?: string) => {
					if (!options.modal) {
						ui.warnings.push(message);
						return;
					}
					ui.modals.push(message + " " + options.detail);
					ui.onConfirm();
					return ui.approve ? confirm : undefined;
				},
				withProgress: (options: any, task: any) => {
					ui.progress.push(options);
					return task({}, token);
				},
				showErrorMessage: (message: string, action?: string) => {
					ui.errors.push(message);
					return action;
				},
				showInformationMessage: (message: string) => ui.info.push(message),
			},
		};
		Module._load = (id: string, ...args: unknown[]) => (id === "vscode" ? vscode : originalLoad(id, ...args));
		for (const path of [
			"./testConnection",
			"./provider",
			"./utils",
			"./vertex/vertexApi",
			"./vertex/stream",
			"./sse",
			"./modelVisibility",
			"./views/formatTransport",
			"./route",
		]) {
			const id = require.resolve(path);
			saved.set(id, require.cache[id]);
			delete require.cache[id];
		}
		const { GenStudioChatModelProvider } = require("./provider") as typeof import("./provider");
		const { testModelConnection } = require("./testConnection") as typeof import("./testConnection");
		const provider = new GenStudioChatModelProvider("test", {} as any, { appendLine() {} } as any);
		// Populate the normal discovery and policy caches without requesting credentials or calling any service.
		const internals = provider as any;
		function add(apiKey: string, apiMode: ModelTransport = "openai", profile?: ProviderProfile) {
			const key = internals.resolveCacheKey(apiKey, profile);
			internals.registerProviderCredential(apiKey, key, profile);
			const models = ["chat", "hidden-image"].map((id) => ({ id, model_type: "大语言模型", apiMode }));
			const entry = internals.createCacheEntry({ models, rawModelCount: 2 }, key, Date.now(), profile);
			internals._lastGoodCacheByKey.set(key, entry);
		}
		const server = { reply: () => new Response("private response") };
		globalThis.fetch = async (url, init) => {
			sent.push({
				url: String(url),
				headers: new Headers(init?.headers),
				body: JSON.parse(String(init?.body)),
				redirect: init?.redirect,
			});
			return server.reply();
		};
		return {
			ui,
			settings,
			add,
			sent,
			server,
			token,
			provider,
			run: (node?: unknown) => testModelConnection(provider, node),
			nodes: async () =>
				(await provider.getModelDescriptions(false, token)).map((model) => ({ kind: "model", ...model })),
		};
	}

	it("lists visible models in each group and sends one fixed prompt using the selected group's protocol and credential", async () => {
		const f = fixture();
		f.add("sk-first");
		f.add("sk-second", "responses");
		f.ui.pickIndex = 1;
		await f.run();
		assert.deepEqual(
			f.ui.picks.map((p) => p.label),
			["chat", "chat"]
		);
		assert.match(f.ui.picks[1].description, /Provider configuration 2.*Responses/);
		assert.match(f.ui.modals[0], /configuration 2.*Responses.*may incur charges/);
		assert.equal(f.ui.progress[0].cancellable, true);
		assert.equal(f.sent.length, 1);
		assert.equal(f.sent[0].url, "https://example.test/maas/v1/responses");
		assert.equal(f.sent[0].headers.get("Authorization"), "Bearer sk-second");
		assert.equal(f.sent[0].redirect, "error");
		assert.deepEqual(f.sent[0].body, {
			model: "chat",
			input: "Reply with OK.",
			store: false,
			stream: true,
			max_output_tokens: 128,
		});
		assert.match(f.ui.info[0], /HTTP 200/);
		assert.doesNotMatch(JSON.stringify(f.ui), /sk-first|sk-second|private response|connectionId/);
	});

	it("verifies a complete native Gemini SSE reply using a single request with no chat history or tools", async () => {
		const f = fixture();
		f.settings.gatewayUrl = "https://cloud.infini-ai.com/maas";
		f.add("sk-test", "vertex");
		f.server.reply = () =>
			new Response(
				[
					'data: {"candidates":[{"content":{"parts":[{"text":"private reply"}]}}]}',
					'data: {"candidates":[{"finishReason":"STOP"}]}',
					'data: {"usageMetadata":{"totalTokenCount":20}}',
				].join("\n\n"),
				{ headers: { "Content-Type": "text/event-stream" } }
			);
		await f.run();
		assert.equal(f.sent.length, 1);
		assert.equal(f.sent[0].url, "https://cloud.infini-ai.com/maas/v1beta/models/chat:streamGenerateContent?alt=sse");
		assert.equal(f.sent[0].headers.get("Authorization"), "Bearer sk-test");
		assert.deepEqual(f.sent[0].body, {
			contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
			generationConfig: { maxOutputTokens: 512 },
		});
		assert.match(f.ui.info[0], /Gemini GenerateContent.*HTTP 200/);
		assert.deepEqual(f.ui.errors, []);
		assert.doesNotMatch(JSON.stringify(f.ui), /sk-test|private reply/);
	});

	it("rejects empty, non-streaming, unfinished, hidden-only, or tool-bearing Gemini responses even on HTTP 200", async () => {
		const f = fixture();
		f.add("sk-test", "vertex");
		const cases = [
			null,
			"",
			'[{"candidates":[{"content":{"parts":[{"text":"private reply"}]},"finishReason":"STOP"}]}]',
			'data: {"error":{"message":"private error"}}',
			'data: {"candidates":[{"content":{"parts":[{"text":"private reply"}]}}]}',
			'data: {"candidates":[{"content":{"parts":[{"text":"private reply"}]},"finishReason":"MAX_TOKENS"}]}',
			'data: {"candidates":[{"content":{"parts":[{"text":"private thought","thought":true}]},"finishReason":"STOP"}]}',
			'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"private_tool","args":{}}}]},"finishReason":"STOP"}]}',
		];
		for (const body of cases) {
			f.server.reply = () => new Response(body);
			await f.run();
			assert.match(f.ui.errors.at(-1)!, /Gemini.*streamGenerateContent.*alt=sse/);
		}
		assert.equal(f.ui.errors.length, cases.length);
		assert.equal(f.sent.length, cases.length);
		assert.deepEqual(f.ui.info, []);
		assert.doesNotMatch(JSON.stringify(f.ui), /sk-test|private/);
		f.server.reply = () => new Response("private error", { status: 403 });
		await f.run();
		assert.match(f.ui.errors.at(-1)!, /HTTP 403.*permissions/);
		assert.equal(f.sent.length, cases.length + 1);
	});

	it("cancels a Gemini test after headers arrive without reporting success or a protocol error", async () => {
		const f = fixture();
		f.add("sk-test", "vertex");
		const listeners = new Set<() => void>();
		f.token.onCancellationRequested = (listener?: () => void) => {
			if (listener) listeners.add(listener);
			return {
				dispose() {
					if (listener) listeners.delete(listener);
				},
			};
		};
		let cancelled = false;
		f.server.reply = () =>
			new Response(
				new ReadableStream({
					start() {
						setImmediate(() => {
							f.token.isCancellationRequested = true;
							for (const listener of listeners) listener();
						});
					},
					cancel() {
						cancelled = true;
					},
				})
			);
		await f.run();
		assert.equal(cancelled, true);
		assert.equal(listeners.size, 0);
		assert.equal(f.sent.length, 1);
		assert.deepEqual([f.ui.info, f.ui.errors], [[], []]);
	});

	it("tests an explicitly selected hidden tree model using its deployment and ignores caller-supplied overrides", async () => {
		const f = fixture();
		f.add("sk-first");
		const profile = makeProfile("extra", "Provider configuration 1", "https://second.test/service");
		f.add("sk-second", "anthropic", profile);
		const target = (await f.nodes()).find((m) => m.id === "hidden-image" && m.deploymentId === "extra");
		await f.run({ ...target, apiKey: "sk-wrong", prompt: "user input", baseUrl: "https://wrong.test" });
		assert.equal(f.ui.picks.length, 0);
		assert.equal(f.ui.modals.length, 1);
		assert.equal(f.sent.length, 1);
		assert.equal(f.sent[0].url, "https://second.test/service/v1/messages");
		assert.equal(f.sent[0].headers.get("x-api-key"), "sk-second");
		assert.equal(f.sent[0].body.model, "hidden-image");
		assert.deepEqual(f.sent[0].body.messages, [{ role: "user", content: [{ type: "text", text: "Reply with OK." }] }]);
	});

	it("uses the selected deployment even when group label, model ID and protocol all match", async () => {
		const f = fixture();
		f.add("sk-first");
		f.add("sk-second", "openai", makeProfile("second", "Provider configuration 1", "https://second.test/service"));
		const [a] = await f.nodes();
		const target = (await f.nodes()).find((m) => m.id === a.id && m.deploymentId === "second")!;
		assert.equal(target.group, a.group);
		assert.equal(target.transport, a.transport);
		assert.notEqual(target.connectionId, a.connectionId);
		f.server.reply = () => new Response("rejected", { status: 401 });
		await f.run(target);
		assert.equal(f.sent[0].headers.get("Authorization"), "Bearer sk-second");
		assert.equal(f.sent[0].url, "https://second.test/service/v1/chat/completions");
		assert.deepEqual(f.ui.commands, ["genstudio.manageDeployments"]);
	});

	it("does not substitute another group or endpoint for malformed, removed or stale selections", async () => {
		const f = fixture();
		f.add("sk-old");
		const [node] = await f.nodes();
		await f.run(null);
		await f.run({ ...node, kind: "account" });
		await f.run({ ...node, transport: "responses" });
		await f.run({ ...node, connectionId: "wrong" });
		assert.equal(f.ui.modals.length, 0);
		f.ui.onConfirm = () => {
			f.settings.gatewayUrl = "https://changed.test";
		};
		await f.run(node);
		f.provider.invalidateDeployments();
		f.add("sk-new");
		await f.run(node);
		assert.equal(f.ui.modals.length, 1);
		assert.equal(f.ui.warnings.length, 6);
		assert.deepEqual(f.sent, []);
	});

	it("never sends a request on picker dismissal, declined consent or cancellation", async () => {
		const f = fixture();
		await f.run();
		assert.match(f.ui.warnings[0], /No visible/);
		f.add("sk-first");
		f.ui.pickIndex = -1;
		await f.run();
		f.ui.pickIndex = 0;
		f.ui.approve = false;
		await f.run();
		f.ui.approve = true;
		f.token.isCancellationRequested = true;
		await f.run();
		assert.equal(f.ui.modals.length, 2);
		assert.equal(f.ui.progress.length, 1);
		assert.deepEqual([f.sent, f.ui.info, f.ui.errors], [[], [], []]);
	});

	it("aborts an in-flight test without surfacing a misleading connection failure", async () => {
		const f = fixture();
		f.add("sk-first");
		let cancel = () => {};
		f.token.onCancellationRequested = (listener?: () => void) => {
			cancel = () => {
				f.token.isCancellationRequested = true;
				listener?.();
			};
			return { dispose() {} };
		};
		let aborted = false;
		globalThis.fetch = async (_, init) => {
			cancel();
			aborted = !!init?.signal?.aborted;
			throw new Error("cancelled");
		};
		await f.run();
		assert.equal(aborted, true);
		assert.deepEqual([f.ui.info, f.ui.errors], [[], []]);
	});

	it("reports actionable HTTP status codes without retrying, disclosing bodies, or exposing network error details", async () => {
		const f = fixture();
		f.add("sk-first");
		const cases = [
			[400, "protocol"],
			[401, "API key"],
			[403, "permissions"],
			[402, "quota"],
			[404, "model ID"],
			[429, "Rate limit"],
			[503, "later"],
		] as const;
		for (const [status, hint] of cases) {
			f.server.reply = () => new Response("sensitive raw body", { status });
			await f.run();
			const error = f.ui.errors.at(-1)!;
			assert.ok(error.includes("HTTP " + status) && error.includes(hint));
		}
		f.server.reply = () => {
			throw new Error("https://private.test/?key=sk-first");
		};
		await f.run();
		assert.match(f.ui.errors.at(-1)!, /proxy/);
		assert.deepEqual(f.ui.commands, ["genstudio.openManageModels", "genstudio.openManageModels"]);
		assert.equal(f.sent.length, cases.length + 1);
		assert.equal(f.sent[0].url, "https://example.test/maas/v1/chat/completions");
		assert.deepEqual(f.sent[0].body.messages, [{ role: "user", content: "Reply with OK." }]);
		assert.doesNotMatch(JSON.stringify(f.ui), /sk-first|private.test|sensitive raw body/);
	});
});
