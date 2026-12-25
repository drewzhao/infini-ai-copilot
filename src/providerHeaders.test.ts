import assert from "assert/strict";
import type { GenStudioLanguageModelChatInformation } from "./grayLanguageModelMetadata";
import type { ToolCallingCapabilitySource } from "./modelCapabilities";

const Module = require("module") as any;

function loadProvider(settings: Record<string, unknown> = {}) {
	const originalLoad = Module._load;
	const cancellationToken = {
		isCancellationRequested: false,
		onCancellationRequested: () => ({ dispose() {} }),
	};
	class TestCancellationTokenSource {
		private cancelled = false;
		private readonly listeners = new Set<() => void>();
		readonly token: {
			readonly isCancellationRequested: boolean;
			onCancellationRequested(listener: () => void): { dispose(): void };
		};
		constructor() {
			const token = {} as TestCancellationTokenSource["token"];
			Object.defineProperty(token, "isCancellationRequested", {
				get: () => this.cancelled,
			});
			token.onCancellationRequested = (listener: () => void) => {
				this.listeners.add(listener);
				return { dispose: () => this.listeners.delete(listener) };
			};
			this.token = token;
		}
		cancel() {
			if (this.cancelled) {
				return;
			}
			this.cancelled = true;
			for (const listener of this.listeners) {
				listener();
			}
		}
		dispose() {
			this.listeners.clear();
		}
	}
	const vscodeMock = {
		version: "1.151.0",
		EventEmitter: class EventEmitter<T> {
			private readonly listeners = new Set<(value: T) => void>();
			event = (listener: (value: T) => void) => {
				this.listeners.add(listener);
				return { dispose: () => this.listeners.delete(listener) };
			};
			fire(value: T) {
				for (const listener of this.listeners) {
					listener(value);
				}
			}
			dispose() {
				this.listeners.clear();
			}
		},
		ThemeIcon: class {
			constructor(readonly id: string) {}
		},
		ThemeColor: class {
			constructor(readonly id: string) {}
		},
		CancellationTokenSource: TestCancellationTokenSource,
		CancellationToken: {
			None: cancellationToken,
		},
		CancellationError: class CancellationError extends Error {},
		ProgressLocation: {
			Notification: 15,
		},
		workspace: {
			getConfiguration: () => ({
				get: (key: string, defaultValue?: unknown) => settings[key] ?? defaultValue,
				inspect: (key: string) => ({ globalValue: settings[key] }),
			}),
		},
		window: {
			showErrorMessage: async () => undefined,
			showWarningMessage: async () => undefined,
			withProgress: async (_options: unknown, task: (progress: unknown, token: unknown) => unknown) =>
				task({}, cancellationToken),
		},
		commands: {
			executeCommand: async () => undefined,
		},
		env: {
			appName: "VS Code",
			openExternal: async () => undefined,
		},
		Uri: {
			parse: (value: string) => ({ toString: () => value }),
		},
		LanguageModelChatMessageRole: {
			User: 1,
			Assistant: 2,
		},
		LanguageModelChatToolMode: {
			Auto: 1,
			Required: 2,
		},
		LanguageModelTextPart: class {
			constructor(readonly value: string) {}
		},
		l10n: {
			t: (message: string, ...args: unknown[]) =>
				args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])),
		},
	};

	// Routing and visibility capture the workspace at import time. The converters
	// also need this fixture's tool-mode enum, even when other suites ran first.
	for (const id of [
		"./provider",
		"./utils",
		"./statusBar",
		"./errorActions",
		"./route",
		"./modelVisibility",
		"./openai/openaiApi",
		"./anthropic/anthropicApi",
		"./responses/responsesApi",
		"./vertex/input",
		"./vertex/vertexApi",
	]) {
		delete require.cache[require.resolve(id)];
	}

	Module._load = (request: string, parent: unknown, isMain: boolean) => {
		if (request === "vscode") {
			return vscodeMock;
		}
		return originalLoad(request, parent, isMain);
	};
	try {
		return { ...(require("./provider") as typeof import("./provider")), vscodeMock };
	} finally {
		Module._load = originalLoad;
	}
}

function cacheEntry(key: string, fetchedAt: number) {
	return {
		key,
		models: [],
		infos: [],
		routes: new Map(),
		discoveryStats: {
			rawModelCount: 0,
			chatModelCount: 0,
			nonChatModelCount: 0,
			unknownModelTypeCount: 0,
			malformedModelCount: 0,
			duplicateModelCount: 0,
			liveOutputLimitCount: 0,
		},
		fetchedAt,
		signature: key,
	};
}

const token = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
};

// Exercise real discovery, policy resolution and request conversion, replacing
// only the two network boundaries. Stop before streaming an unrelated answer.
async function policyFixture(id: string, apiMode?: string, settings: Record<string, unknown> = {}) {
	const { GenStudioChatModelProvider, vscodeMock } = loadProvider(settings);
	const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
	const apiKey = "sk-test";
	const options = { silent: true, configuration: { apiKey } };
	const row = { id, apiMode, model_type: "大语言模型", context_length: 262144, max_output_length: 131072 };
	const discovery = { models: [row], rawModelCount: 1, malformedModelCount: 0, duplicateModelCount: 0 };
	let fetches = 0;
	let offline = false;
	(provider as any).fetchAndNormalizeModels = async (_key: string, key: string) => {
		fetches++;
		if (offline) throw new Error("discovery unavailable");
		return (provider as any).createCacheEntry(discovery, key, Date.now());
	};
	const visible = () => provider.provideLanguageModelChatInformation(options, token);
	const pick = async (): Promise<GenStudioLanguageModelChatInformation> => (await visible())[0];
	await (provider as any).getModelCache(apiKey, false, token);
	const model = await pick();
	assert.equal(model.id, id);

	type RequestOptions = {
		maxOutputTokens?: number;
		runtimeLimit?: number;
		toolMode?: "Auto" | "Required";
		rejectStatus?: number;
	};
	async function send({ maxOutputTokens, runtimeLimit, toolMode, rejectStatus }: RequestOptions = {}) {
		let sent: { url: string; body: any } | undefined;
		const intercepted = new vscodeMock.CancellationError();
		(provider as any).postJsonWithRetry = async (_run: unknown, url: string, _headers: unknown, body: unknown) => {
			assert.equal(sent, undefined, "Do not retry with another protocol");
			sent = { url, body };
			if (rejectStatus) throw new (require("./utils").HttpError)(rejectStatus, "Bad Request", "");
			throw intercepted;
		};
		// The converters also read VS Code settings lazily during a request.
		const originalLoad = Module._load;
		Module._load = (request: string, ...args: unknown[]) =>
			request === "vscode" ? vscodeMock : originalLoad(request, ...args);
		try {
			// Always send with the originally selected object, including after a settings change.
			await provider.provideLanguageModelChatResponse(
				model,
				apiMode === "vertex"
					? [{ role: 1, name: undefined, content: [new vscodeMock.LanguageModelTextPart("Hello")] }]
					: [],
				{
					modelConfiguration: { maxOutputTokens },
					modelOptions: runtimeLimit === undefined ? undefined : { max_tokens: runtimeLimit },
					toolMode: vscodeMock.LanguageModelChatToolMode[toolMode ?? "Auto"],
					tools: toolMode ? [{ name: "lookup", description: "Look up a value" }] : undefined,
				} as any,
				{ report() {} },
				token
			);
			assert.fail("Expected the mock transport to interrupt the request");
		} catch (error) {
			if (error !== intercepted) throw error;
		} finally {
			Module._load = originalLoad;
		}
		assert.ok(sent);
		return sent;
	}
	return {
		provider,
		model,
		visible,
		pick,
		send,
		settings,
		fetches: () => fetches,
		setOffline: (value: boolean) => (offline = value),
	};
}

async function checkToolPolicy(
	fixture: Awaited<ReturnType<typeof policyFixture>>,
	transport: "openai" | "anthropic" | "responses",
	source: Exclude<ToolCallingCapabilitySource, "api">,
	gateway = "https://cloud.infini-ai.com/maas"
) {
	const enabled = source === "extension" || source === "user-enabled";
	const endpoint = { openai: "chat.completions", anthropic: "messages", responses: "responses" }[transport];
	const picked = await fixture.pick();
	assert.equal(picked.id, fixture.model.id);
	assert.equal(picked.isUserSelectable, true);
	assert.equal(picked.isBYOK, enabled);
	assert.equal(picked.capabilities.toolCalling, enabled);
	assert.ok(picked.detail?.includes(endpoint), picked.detail);

	const [view] = await fixture.provider.getModelDescriptions(false, token);
	assert.equal(view.id, picked.id);
	assert.equal(view.transport, transport);
	assert.equal(view.endpointKind, endpoint);
	assert.equal(view.toolCalling, enabled);
	assert.equal(view.toolCallingSource, source);
	assert.ok(view.policyDetail && picked.tooltip?.includes(view.policyDetail));

	const { url, body } = await fixture.send({ toolMode: "Auto" });
	assert.equal(url, gateway + "/v1/" + (transport === "openai" ? "chat/completions" : endpoint));
	assert.equal(body.model, picked.id);
	if (enabled) {
		assert.equal(body.tools.length, 1);
		const [tool] = body.tools;
		assert.equal(transport === "openai" ? tool.function.name : tool.name, "lookup");
		assert.equal(body.tool_choice?.type ?? body.tool_choice, "auto");
	} else {
		assert.equal(body.tools, undefined);
		assert.equal(body.tool_choice, undefined);
	}
	return view;
}

describe("GenStudioChatModelProvider resolved model policy", () => {
	for (const [id, transport] of [
		["qwen3.8-max", "responses"],
		["minimax-m4", "anthropic"],
		["deepseek-v4.1-flash-1017", "anthropic"],
		["qwen3.6-27b", "openai"],
		["qwen3.6-35b-a3b", "openai"],
		["xing4.1-preview", "openai"],
		["minimax-m2.7", "anthropic"],
	] as const) {
		it(`agrees on automatic ${transport} tools for ${id} in the picker, Models and requests`, async () => {
			const fixture = await policyFixture(id);
			try {
				const view = await checkToolPolicy(fixture, transport, "extension");
				assert.equal(view.defaultTransport, transport);
				assert.notEqual(view.routeSource, "user");
			} finally {
				fixture.provider.dispose();
			}
		});
	}

	it("uses stateless Responses for cloud GPT tools without altering user protocol or tool settings", async () => {
		for (const version of ["6", "6.2"]) {
			const fixture = await policyFixture(`gpt-${version}-sol`);
			const { provider, model, settings, send } = fixture;
			try {
				const defaults = await checkToolPolicy(fixture, "responses", "extension");
				assert.equal(defaults.routeSource, "catalog");
				assert.equal(defaults.warnOnChatTools, true);
				assert.match(defaults.policyDetail ?? "", /Built-in reasoning replay profile available/);
				const { body } = await send({ toolMode: "Auto" });
				assert.equal(body.store, false);
				assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
				assert.ok(!("previous_response_id" in body));
				assert.ok(!("reasoning" in body));
				await assert.rejects(send({ toolMode: "Auto", rejectStatus: 400 }), /HTTP 400 Bad Request/);
				assert.deepEqual(settings, {});

				settings.modelRoutes = [{ pattern: model.id, transport: "responses" }];
				settings.toolCallingModels = [model.id];
				const before = structuredClone(settings);
				provider.rebuildCachedModelMetadata();
				const explicit = await checkToolPolicy(fixture, "responses", "user-enabled");
				assert.equal(explicit.routeSource, "user");
				assert.deepEqual(settings, before);

				settings.modelRoutes = [{ pattern: "gpt-*", transport: "openai" }];
				provider.rebuildCachedModelMetadata();
				const chat = await checkToolPolicy(fixture, "openai", "user-enabled");
				assert.equal(chat.defaultTransport, "responses");
				assert.equal(chat.warnOnChatTools, true);
				assert.match(chat.policyDetail ?? "", /No built-in replay profile/);
				delete settings.toolCallingModels;
				provider.rebuildCachedModelMetadata();
				await checkToolPolicy(fixture, "openai", "unknown");

				delete settings.modelRoutes;
				settings.disableToolCallingModels = [model.id];
				provider.rebuildCachedModelMetadata();
				await checkToolPolicy(fixture, "responses", "user-disabled");
			} finally {
				provider.dispose();
			}
		}
	});

	it("omits outdated endpoint and tool labels when disabling a family default", async () => {
		const fixture = await policyFixture("kimi-k2.6");
		try {
			const view = await checkToolPolicy(fixture, "openai", "extension");
			assert.match(view.policyDetail ?? "", /Model family/);
			const info = await fixture.pick();
			assert.doesNotMatch(info.detail ?? "", /Claude-compatible/);
			assert.doesNotMatch(String(info.tooltip), /Endpoint: Claude/);
			fixture.settings.disableToolCallingModels = [info.id];
			fixture.provider.rebuildCachedModelMetadata();
			await checkToolPolicy(fixture, "openai", "user-disabled");
			const disabled = await fixture.pick();
			assert.match(disabled.detail ?? "", /Chat only/);
			assert.doesNotMatch(disabled.detail ?? "", /Tools/);
			assert.doesNotMatch(String(disabled.tooltip), /Capabilities:.*Tools/);
		} finally {
			fixture.provider.dispose();
		}
	});

	it("keeps a private model selectable without importing public tool support", async () => {
		const gatewayUrl = "https://private.invalid/maas";
		const fixture = await policyFixture("qwen3.6-27b", undefined, { gatewayUrl });
		try {
			await checkToolPolicy(fixture, "openai", "unknown", gatewayUrl);
		} finally {
			fixture.provider.dispose();
		}
	});

	it("keeps a hidden Agent model in Models while excluding it from the picker", async () => {
		const { provider, model, settings, visible, pick, fetches } = await policyFixture("minimax-m4");
		try {
			settings.hiddenModels = [model.id];
			provider.notifyModelVisibilityChanged();
			assert.deepEqual(await visible(), []);
			assert.deepEqual(await provider.getModelDescriptions(false, token, true), []);
			const [view] = await provider.getModelDescriptions(false, token);
			assert.equal(view.id, model.id);
			assert.equal(view.toolCalling, true);
			settings.hiddenModels = [];
			provider.notifyModelVisibilityChanged();
			assert.equal((await pick()).id, model.id);
			assert.equal(fetches(), 1);
		} finally {
			provider.dispose();
		}
	});

	it("rechecks tools on an already selected model when the user switches from Responses to Chat", async () => {
		const fixture = await policyFixture("qwen3.8-max");
		const { provider, model, settings, send, fetches } = fixture;
		try {
			assert.equal(model.capabilities.toolCalling, true);
			settings.modelRoutes = [{ pattern: model.id, transport: "openai" }];
			provider.rebuildCachedModelMetadata();
			const view = await checkToolPolicy(fixture, "openai", "unknown");
			assert.equal(view.routeSource, "user");
			assert.equal(view.defaultTransport, "responses");
			await assert.rejects(
				send({ toolMode: "Required" }),
				/Tool calling is unavailable for qwen3\.8-max on chat\.completions/
			);

			settings.toolCallingModels = [model.id];
			provider.rebuildCachedModelMetadata();
			await checkToolPolicy(fixture, "openai", "user-enabled");

			settings.disableToolCallingModels = [model.id];
			provider.rebuildCachedModelMetadata();
			await checkToolPolicy(fixture, "openai", "user-disabled");
			assert.equal(fetches(), 1);
		} finally {
			provider.dispose();
		}
	});

	it("marks a failed refresh as cached before TTL expiry and clears the marker on identical recovery", async () => {
		const { provider, setOffline, pick, model } = await policyFixture("kimi-k3", "openai");
		const marker = /Using cached model information/;
		const detail = async () => (await provider.getModelDescriptions(false, token))[0].policyDetail ?? "";
		try {
			assert.doesNotMatch(String(model.tooltip), marker);
			setOffline(true);
			await assert.rejects(provider.getModelDescriptions(true, token), /discovery unavailable/);
			assert.match(String((await pick()).tooltip), marker);
			assert.match(await detail(), marker);
			assert.doesNotMatch(String(model.tooltip), marker);
			let changes = 0;
			provider.onDidChangeLanguageModelChatInformation(() => changes++);
			setOffline(false);
			await provider.getModelDescriptions(true, token);
			assert.ok(changes > 0, "refresh the picker to remove the stale label");
			assert.equal((await pick()).tooltip, model.tooltip);
			assert.doesNotMatch(await detail(), marker);
		} finally {
			provider.dispose();
		}
	});

	it("applies replay opt-in and an explicit disable to an already selected model without rediscovery", async () => {
		const { provider, model, settings, pick, send, fetches } = await policyFixture("glm-4.6", "openai");
		try {
			assert.match(String(model.tooltip), /Default reasoning replay is off/);
			assert.equal((await send()).body.thinking?.clear_thinking, undefined);
			settings.enableThinkingRoundTripForModels = [model.id];
			provider.rebuildCachedModelMetadata();
			assert.match(String((await pick()).tooltip), /Default reasoning replay: Tool calls only/);
			assert.equal((await send()).body.thinking.clear_thinking, false);
			settings.disableThinkingForModels = [model.id];
			provider.rebuildCachedModelMetadata();
			assert.match(String((await pick()).tooltip), /Default reasoning replay is off/);
			assert.deepEqual((await send()).body.thinking, { type: "disabled" });
			assert.equal(fetches(), 1);
		} finally {
			provider.dispose();
		}
	});

	it("offers a larger Qwen cap but keeps the reserve without Copilot session hints", async () => {
		const { provider, model, send } = await policyFixture("qwen4-max", "openai");
		try {
			assert.equal(model.maxOutputTokens, 32768);
			const picker = model.configurationSchema?.properties.maxOutputTokens;
			assert.equal(model.maxInputTokens, 229376);
			assert.equal(picker?.maximum, 65536);
			assert.deepEqual(picker?.enum, [0, 1024, 4096, 8192, 16384, 32768, 65536]);
			for (const [maxOutputTokens, runtimeLimit, expected] of [
				[undefined, undefined, 32768],
				[0, 32768, 32768],
				[undefined, 2048, 2048],
				[4096, 32768, 4096],
				[4096, 1024, 1024],
				[131072, 32768, 32768],
				[1048576, 2048, 2048],
				[131072, 131072, 32768],
			]) {
				const { url, body } = await send({ maxOutputTokens, runtimeLimit });
				assert.ok(url.endsWith("/chat/completions"), url);
				assert.equal(body.max_tokens, expected);
				assert.equal(body.max_completion_tokens, undefined);
			}
		} finally {
			provider.dispose();
		}
	});

	for (const [apiMode, path] of [
		["anthropic", "/messages"],
		["vertex", ":streamGenerateContent?alt=sse"],
	]) {
		it(`allows explicit ${apiMode} outputs above the default cap up to the discovered ceiling`, async () => {
			const { provider, model, send } = await policyFixture("test-model", apiMode);
			try {
				assert.equal(model.maxOutputTokens, 32768);
				const output = async (requested?: number) => {
					const { url, body } = await send({ maxOutputTokens: requested });
					assert.ok(url.endsWith(path), url);
					return apiMode === "vertex" ? body.generationConfig.maxOutputTokens : body.max_tokens;
				};
				const defaultOutput = await output();
				assert.equal(defaultOutput, 32768);
				assert.equal(await output(65536), 65536);
				assert.equal(await output(131072), 131072);
				assert.equal(await output(131073), defaultOutput);
			} finally {
				provider.dispose();
			}
		});
	}
});

describe("GenStudioChatModelProvider request headers", () => {
	it("sends Bearer auth as well as x-api-key on Anthropic Messages routes", () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);

		const headers = (provider as any).requestHeaders({ transport: "anthropic" }, "sk-test");

		assert.equal(headers.Authorization, "Bearer sk-test");
		assert.equal(headers["x-api-key"], "sk-test");
		assert.equal(headers["anthropic-version"], "2023-06-01");
		assert.equal(headers["Content-Type"], "application/json");
	});
});

describe("GenStudioChatModelProvider model metadata", () => {
	it("advertises every live-verified fallback as Agent-capable on its automatic route", async () => {
		for (const id of [
			"deepseek-v3",
			"glm-4.5-air",
			"gpt-oss-120b",
			"gpt-5.4",
			"claude-haiku-4-5-20251001",
			"gemini-3.1-flash-lite-preview",
			"minimax-m2.7",
			"minimax-m3",
		]) {
			const { provider, model } = await policyFixture(id);
			try {
				assert.equal(model.capabilities.toolCalling, true, id);
			} finally {
				provider.dispose();
			}
		}
	});

	it("automatically selects Messages with Agent tools for Claude catalog models", async () => {
		for (const id of [
			"claude-haiku-4-5-20251001",
			"claude-opus-4-6",
			"claude-opus-4-7",
			"claude-opus-4-8",
			"claude-sonnet-4-20250514",
			"claude-sonnet-4-5-20250929",
			"claude-sonnet-4-6",
		]) {
			const { provider, model } = await policyFixture(id);
			try {
				const [view] = await provider.getModelDescriptions(false, token);
				assert.equal(view.transport, "anthropic", id);
				assert.equal(model.capabilities.toolCalling, true, id);
			} finally {
				provider.dispose();
			}
		}
	});

	it("advertises Kimi K3 vision without repartitioning its token limits", () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);

		const info = (provider as any).toLanguageModelInfo(
			{
				id: "kimi-k3",
				object: "model",
				created: 0,
				owned_by: "",
				model_type: "多模态模型",
				context_length: 1048576,
				max_output_length: 1048576,
			},
			{
				transport: "openai",
				endpointKind: "chat.completions",
				baseUrl: "https://cloud.infini-ai.com/maas/v1",
				source: "metadata",
			}
		);

		assert.equal(info.capabilities.imageInput, true);
		assert.equal(info.maxInputTokens, 1015808);
		// Advertised output is capped so maxInput+maxOutput stays near the real
		// 1M context window (consumers like the agents-window BYOK bridge derive
		// a context window by summing the two). The catalog's 1M output ceiling
		// remains reachable through explicit per-model configuration.
		assert.equal(info.maxOutputTokens, 32768);
	});
});

describe("GenStudioChatModelProvider model cache", () => {
	it("does not duplicate configurable provider models in VS Code's groupless discovery pass", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		(provider as any)._providerGroups.set("cache-key", {
			name: "Provider configuration 1",
			apiKey: "sk-group",
			cacheKey: "cache-key",
		});

		const result = await provider.provideLanguageModelChatInformation({ silent: true }, token as any);

		assert.deepEqual(result, []);
		assert.equal((provider as any)._providerGroups.size, 0);
	});

	it("reports a configured provider group whose API key is missing", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);

		await assert.rejects(
			provider.provideLanguageModelChatInformation({ silent: true, configuration: {} } as any, token as any),
			/no API key/
		);
	});

	it("binds each configured model object to its exact API key", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const info = { id: "test-model" };
		const entry = { ...cacheEntry("cache-key", Date.now()), infos: [info] };
		(provider as any).buildCacheKey = () => "cache-key";
		(provider as any)._cacheByKey.set("cache-key", entry);
		(provider as any)._lastGoodCacheByKey.set("cache-key", entry);

		const result = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-group" } } as any,
			token as any
		);

		assert.deepEqual(result, [info]);
		assert.notEqual(result[0], info);
		assert.equal((provider as any)._modelCredentials.get(info), undefined);
		assert.deepEqual((provider as any)._modelCredentials.get(result[0]), {
			name: "Provider configuration 1",
			apiKey: "sk-group",
			cacheKey: "cache-key",
		});
	});

	it("keeps same-key provider model objects isolated while sharing credential-scoped cache state", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const info = { id: "test-model" };
		const entry = { ...cacheEntry("cache-key", Date.now()), infos: [info] };
		(provider as any).buildCacheKey = () => "cache-key";
		(provider as any)._cacheByKey.set("cache-key", entry);
		(provider as any)._lastGoodCacheByKey.set("cache-key", entry);

		const first = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-shared" } } as any,
			token as any
		);
		const second = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-shared" } } as any,
			token as any
		);

		assert.notEqual(first[0], second[0]);
		assert.equal((provider as any)._modelCredentials.get(first[0]), (provider as any)._modelCredentials.get(second[0]));
		assert.deepEqual([...((provider as any)._providerGroups as Map<string, unknown>).keys()], ["cache-key"]);
		assert.equal((provider as any)._cacheByKey.get("cache-key"), entry);
		assert.equal((provider as any)._lastGoodCacheByKey.get("cache-key"), entry);
	});

	it("settles cached models after the groupless RPC gap without rediscovery", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const info = { id: "test-model" };
		const entry = { ...cacheEntry("cache-key", Date.now()), infos: [info] };
		(provider as any).buildCacheKey = () => "cache-key";
		let resolveFetch!: (entry: any) => void;
		let fetches = 0;
		(provider as any).fetchAndNormalizeModels = async () => {
			fetches++;
			return await new Promise<typeof entry>((resolve) => {
				resolveFetch = resolve;
			});
		};
		let changes = 0;
		provider.onDidChangeLanguageModelChatInformation(() => changes++);

		await provider.provideLanguageModelChatInformation({ silent: true }, token as any);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await assert.rejects(
			provider.provideLanguageModelChatInformation({ silent: true, configuration: {} } as any, token as any),
			/no API key/
		);
		const initial = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-group" } } as any,
			token as any
		);
		assert.deepEqual(initial, []);
		assert.equal(fetches, 1);
		const discovery = (provider as any)._modelDiscoveryOperations.get("cache-key").promise;
		resolveFetch(entry);
		await discovery;
		assert.equal(changes, 1);

		for (let cycle = 0; cycle < 2; cycle++) {
			await provider.provideLanguageModelChatInformation({ silent: true }, token as any);
			await new Promise((resolve) => setTimeout(resolve, 0));
			await assert.rejects(
				provider.provideLanguageModelChatInformation({ silent: true, configuration: {} } as any, token as any),
				/no API key/
			);
			const resolved = await provider.provideLanguageModelChatInformation(
				{ silent: true, configuration: { apiKey: "sk-group" } } as any,
				token as any
			);
			assert.equal(resolved.length, 1);
			assert.equal(resolved[0].id, "test-model");
		}

		assert.equal(fetches, 1);
		assert.equal(changes, 1);
	});

	it("retains distinct credentials when VS Code resolves multiple configurations without group names", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const info = { id: "test-model" };
		(provider as any).buildCacheKey = (apiKey: string) => `cache-${apiKey}`;
		for (const apiKey of ["sk-a", "sk-b"]) {
			const key = `cache-${apiKey}`;
			const entry = { ...cacheEntry(key, Date.now()), infos: [info] };
			(provider as any)._cacheByKey.set(key, entry);
			(provider as any)._lastGoodCacheByKey.set(key, entry);
		}

		const first = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-a" } } as any,
			token as any
		);
		const second = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-b" } } as any,
			token as any
		);

		assert.equal((provider as any)._modelCredentials.get(first[0]).apiKey, "sk-a");
		assert.equal((provider as any)._modelCredentials.get(second[0]).apiKey, "sk-b");
		assert.deepEqual(
			[...((provider as any)._providerGroups as Map<string, unknown>).keys()],
			["cache-sk-a", "cache-sk-b"]
		);
	});

	it("disambiguates credential-scoped caches when base cache keys collide", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const info = { id: "test-model" };
		(provider as any).buildCacheKey = () => "colliding-cache-key";
		const firstKey = (provider as any).resolveCacheKey("sk-a");
		const secondKey = (provider as any).resolveCacheKey("sk-b");
		assert.equal(firstKey, "colliding-cache-key");
		assert.notEqual(secondKey, firstKey);
		assert.equal((provider as any).resolveCacheKey("sk-a"), firstKey);
		assert.equal((provider as any).resolveCacheKey("sk-b"), secondKey);
		for (const key of [firstKey, secondKey]) {
			const entry = { ...cacheEntry(key, Date.now()), infos: [info] };
			(provider as any)._cacheByKey.set(key, entry);
			(provider as any)._lastGoodCacheByKey.set(key, entry);
		}

		const first = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-a" } } as any,
			token as any
		);
		const second = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-b" } } as any,
			token as any
		);

		assert.equal((provider as any)._modelCredentials.get(first[0]).apiKey, "sk-a");
		assert.equal((provider as any)._modelCredentials.get(second[0]).apiKey, "sk-b");
		assert.deepEqual([...((provider as any)._providerGroups as Map<string, unknown>).keys()], [firstKey, secondKey]);
	});

	it("uses the model object's bound credential after another configuration is resolved", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const info = { id: "test-model" };
		(provider as any).buildCacheKey = (apiKey: string) => `cache-${apiKey}`;
		for (const apiKey of ["sk-a", "sk-b"]) {
			const key = `cache-${apiKey}`;
			const entry = { ...cacheEntry(key, Date.now()), infos: [info] };
			(provider as any)._cacheByKey.set(key, entry);
			(provider as any)._lastGoodCacheByKey.set(key, entry);
		}

		const first = await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-a" } } as any,
			token as any
		);
		await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-b" } } as any,
			token as any
		);

		let cacheCredential: string | undefined;
		let requestCredential: string | undefined;
		(provider as any).getModelCache = async (apiKey: string) => {
			cacheCredential = apiKey;
			return {
				...cacheEntry(`cache-${apiKey}`, Date.now()),
				models: [{ id: "test-model" }],
				routes: new Map([
					[
						"test-model",
						{
							transport: "openai",
							baseUrl: "https://example.test/v1",
							endpointKind: "chat-completions",
							source: "default",
						},
					],
				]),
			};
		};
		(provider as any).runOpenAIRequest = async (
			_model: unknown,
			_messages: unknown,
			_options: unknown,
			_progress: unknown,
			_token: unknown,
			apiKey: string
		) => {
			requestCredential = apiKey;
		};

		await provider.provideLanguageModelChatResponse(
			first[0] as any,
			[],
			{} as any,
			{ report() {} } as any,
			token as any
		);

		assert.equal(cacheCredential, "sk-a");
		assert.equal(requestCredential, "sk-a");
	});

	it("refreshes an expired silent discovery cache instead of pinning last-good data forever", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const stale = cacheEntry("cache-key", Date.now() - 1000);
		const fresh = cacheEntry("cache-key", Date.now());
		(provider as any).buildCacheKey = () => "cache-key";
		(provider as any).getCacheTtlMs = () => 10;
		(provider as any)._cacheByKey.set("cache-key", stale);
		(provider as any)._lastGoodCacheByKey.set("cache-key", stale);
		let fetches = 0;
		(provider as any).fetchAndNormalizeModels = async () => {
			fetches++;
			return fresh;
		};

		const result = await (provider as any).getModelCache("sk-test", true, token);

		assert.equal(result, fresh);
		assert.equal(fetches, 1);
	});

	it("uses matching last-good data when a foreground refresh fails", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const stale = cacheEntry("cache-key", Date.now() - 1000);
		(provider as any).buildCacheKey = () => "cache-key";
		(provider as any).getCacheTtlMs = () => 10;
		(provider as any)._lastGoodCacheByKey.set("cache-key", stale);
		(provider as any).fetchAndNormalizeModels = async () => {
			throw new Error("discovery unavailable");
		};

		const result = await (provider as any).getModelCache("sk-test", false, token);

		assert.equal(result, stale);
		assert.match((provider as any)._modelDiscoveryFailures.get("cache-key").error.message, /discovery unavailable/);
	});

	it("serves stale request metadata immediately while refreshing it silently", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const stale = cacheEntry("cache-key", Date.now() - 1000);
		const fresh = cacheEntry("cache-key", Date.now());
		(provider as any).buildCacheKey = () => "cache-key";
		(provider as any).getCacheTtlMs = () => 10;
		(provider as any)._cacheByKey.set("cache-key", stale);
		(provider as any)._lastGoodCacheByKey.set("cache-key", stale);
		let fetches = 0;
		(provider as any).fetchAndNormalizeModels = async () => {
			fetches++;
			return fresh;
		};

		const result = await (provider as any).getModelCache("sk-test", false, token, false, true);
		await Promise.resolve();

		assert.equal(result, stale);
		assert.equal(fetches, 1);
	});

	it("starts one background discovery for many concurrent VS Code resolutions", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		(provider as any).buildCacheKey = () => "cache-key";
		let resolveFetch!: (entry: ReturnType<typeof cacheEntry>) => void;
		let fetches = 0;
		(provider as any).fetchAndNormalizeModels = async () => {
			fetches++;
			return await new Promise<ReturnType<typeof cacheEntry>>((resolve) => {
				resolveFetch = resolve;
			});
		};

		const results = await Promise.all(
			Array.from({ length: 20 }, () =>
				provider.provideLanguageModelChatInformation(
					{ silent: true, configuration: { apiKey: "sk-group" } } as any,
					token as any
				)
			)
		);

		assert.equal(fetches, 1);
		assert.ok(results.every((result) => result.length === 0));
		resolveFetch(cacheEntry("cache-key", Date.now()));
		await (provider as any)._modelDiscoveryOperations.get("cache-key").promise;
	});

	it("reuses a cached discovery failure without issuing another request during cooldown", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		(provider as any).buildCacheKey = () => "cache-key";
		let fetches = 0;
		(provider as any).fetchAndNormalizeModels = async () => {
			fetches++;
			return cacheEntry("cache-key", Date.now());
		};
		(provider as any).recordDiscoveryFailure("cache-key", new Error("discovery unavailable"));

		const results = await Promise.allSettled(
			Array.from({ length: 20 }, () =>
				provider.provideLanguageModelChatInformation(
					{ silent: true, configuration: { apiKey: "sk-group" } } as any,
					token as any
				)
			)
		);

		assert.equal(fetches, 0);
		assert.ok(results.every((result) => result.status === "rejected"));
	});

	it("starts a background retry when a discovery cooldown expires", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		(provider as any)._providerGroups.set("cache-key", {
			name: "Provider configuration 1",
			apiKey: "sk-group",
			cacheKey: "cache-key",
		});
		(provider as any)._modelDiscoveryFailures.set("cache-key", {
			error: new Error("discovery unavailable"),
			category: "network",
			failedAt: Date.now(),
			retryAt: Date.now(),
			failureCount: 1,
		});
		let retries = 0;
		(provider as any).ensureBackgroundDiscovery = () => retries++;

		(provider as any).scheduleModelDiscoveryRetry("cache-key", Date.now());
		await new Promise((resolve) => setTimeout(resolve, 0));

		assert.equal(retries, 1);
		assert.equal((provider as any)._modelDiscoveryRetryTimers.size, 0);
	});

	it("does not fire a provider change event when refreshed metadata is unchanged", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		const previous = cacheEntry("cache-key", Date.now() - 1000);
		const refreshed = cacheEntry("cache-key", Date.now());
		(provider as any).buildCacheKey = () => "cache-key";
		(provider as any)._lastGoodCacheByKey.set("cache-key", previous);
		(provider as any).fetchAndNormalizeModels = async () => refreshed;
		let changes = 0;
		provider.onDidChangeLanguageModelChatInformation(() => changes++);

		await (provider as any).getModelCache("sk-test", false, token, true);

		assert.equal(changes, 0);
	});

	it("aborts the active discovery when models are invalidated", async () => {
		const { GenStudioChatModelProvider } = loadProvider();
		const provider = new GenStudioChatModelProvider("test-agent", {} as any, { appendLine() {} } as any);
		(provider as any).buildCacheKey = () => "cache-key";
		let observedToken: any;
		(provider as any).fetchAndNormalizeModels = async (_apiKey: string, _key: string, fetchToken: any) => {
			observedToken = fetchToken;
			return await new Promise(() => undefined);
		};

		await provider.provideLanguageModelChatInformation(
			{ silent: true, configuration: { apiKey: "sk-group" } } as any,
			token as any
		);
		assert.equal(observedToken.isCancellationRequested, false);

		provider.refreshModels();

		assert.equal(observedToken.isCancellationRequested, true);
		assert.equal((provider as any)._modelDiscoveryOperations.size, 0);
	});
});
