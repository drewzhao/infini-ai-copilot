import assert from "assert/strict";
import { makeProfile, type ProviderProfile } from "./providerProfile";
import type { RequestSummary } from "./requestDiagnostics";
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
		const logs: string[] = [];
		const copied: RequestSummary[] = [];
		const ui = {
			picks: [] as { label: string; description: string }[],
			pickIndex: 0,
			approve: true,
			tools: false,
			onConfirm: () => {},
			modals: [] as string[],
			warnings: [] as string[],
			errors: [] as string[],
			errorActions: [] as string[][],
			onError: async (actions: string[]) => actions.find((action) => action.startsWith("Manage")),
			info: [] as string[],
			commands: [] as string[],
			progress: [] as { cancellable: boolean }[],
		};
		const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
		const vscode = {
			CancellationError: class extends Error {},
			LanguageModelTextPart: class {
				constructor(readonly value: string) {}
			},
			LanguageModelChatToolMode: { Auto: 1, Required: 2 },
			LanguageModelToolCallPart: class {
				constructor(
					readonly callId: string,
					readonly name: string,
					readonly input: object
				) {}
			},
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
				showWarningMessage: (message: string, options: any, confirm?: string, tools?: string) => {
					if (!options.modal) {
						ui.warnings.push(message);
						return;
					}
					ui.modals.push(message + " " + options.detail);
					ui.onConfirm();
					return ui.approve ? (ui.tools ? tools : confirm) : undefined;
				},
				withProgress: (options: any, task: any) => {
					ui.progress.push(options);
					return task({}, token);
				},
				showErrorMessage: (message: string, ...actions: string[]) => {
					ui.errors.push(message);
					ui.errorActions.push(actions);
					return ui.onError(actions);
				},
				showInformationMessage: (message: string) => ui.info.push(message),
			},
		};
		Module._load = (id: string, ...args: unknown[]) => (id === "vscode" ? vscode : originalLoad(id, ...args));
		for (const path of [
			"./testConnection",
			"./requestReport",
			"./toolProbe",
			"./responses/responsesApi",
			"./openai/openaiApi",
			"./anthropic/anthropicApi",
			"./commonApi",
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
		const provider = new GenStudioChatModelProvider(
			"test",
			{} as any,
			{
				appendLine: (line: string) => logs.push(line),
			} as any
		);
		provider.copyDiagnosticReport = async (report) => {
			copied.push(report);
		};
		// Populate the normal discovery and policy caches without requesting credentials or calling any service.
		const internals = provider as any;
		function add(apiKey: string, apiMode: ModelTransport = "openai", profile?: ProviderProfile, toolModel?: string) {
			const key = internals.resolveCacheKey(apiKey, profile);
			internals.registerProviderCredential(apiKey, key, profile);
			const models = [toolModel ?? "chat", "hidden-image"].map((id) => ({
				id,
				model_type: "大语言模型",
				apiMode,
				capabilities: { toolCalling: id === toolModel },
			}));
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
			copied,
			logs,
			history: () => provider.getRecentRequests(),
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
		const { recent, failures } = f.history();
		assert.equal(recent.length, 1);
		assert.deepEqual(failures, []);
		const [report] = recent;
		assert.equal(report.kind, "connection_test");
		assert.equal(report.protocol, "responses");
		assert.equal(report.outcome, "completed");
		assert.equal(report.attempts.length, 1);
		assert.equal(report.attempts[0].trigger, "connection_test");
		assert.equal(report.attempts[0].httpStatus, 200);
		assert.equal(report.attempts[0].stream, undefined);
		assert.equal(report.usage.retries.requests, 0);
		assert.doesNotMatch(
			JSON.stringify([f.ui, f.logs, report]),
			/sk-first|sk-second|private response|connectionId|Reply with OK/
		);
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
				{ headers: { "Content-Type": "text/event-stream", "x-request-id": "req_abcdef0123456789" } }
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
		const [attempt] = f.history().recent[0].attempts;
		assert.equal(attempt.trace, "x-request-id=req_abcdef0123456789");
		assert.equal(attempt.stream?.events, 3);
		assert.equal(attempt.stream?.terminal, "STOP");
		assert.equal(attempt.parsedGemini?.calls, 0);
		assert.doesNotMatch(JSON.stringify([f.ui, f.logs, f.history()]), /sk-test|private reply/);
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
		assert.equal(f.history().failures.length, cases.length);
		assert.ok(f.history().failures.every((report) => report.attempts[0].httpStatus === 200));
		assert.ok(f.ui.errorActions.every((actions) => actions.includes("Copy Diagnostic Report")));
		assert.doesNotMatch(JSON.stringify([f.ui, f.logs, f.history()]), /sk-test|private/);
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
		const { recent, failures } = f.history();
		assert.deepEqual(failures, []);
		assert.equal(recent[0].outcome, "cancelled");
		assert.equal(recent[0].attempts[0].httpStatus, 200);
		assert.equal(recent[0].attempts[0].errorCode, "CANCELLED");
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
		assert.deepEqual(f.history().recent, []);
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
		const { recent } = f.history();
		assert.equal(recent.length, 1);
		assert.equal(recent[0].errorCode, "CANCELLED");
		assert.deepEqual(recent[0].attempts, []);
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
		assert.equal(f.history().recent[0].attempts[0].outcome, "cancelled");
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
			const [report] = f.history().failures;
			assert.equal(report.errorCode, "HTTP");
			assert.equal(report.attempts[0].httpStatus, status);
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
		assert.equal(f.history().failures[0].errorCode, "NETWORK");
		assert.ok(f.ui.errorActions.every((actions) => actions.includes("Copy Diagnostic Report")));
		assert.doesNotMatch(JSON.stringify([f.ui, f.logs, f.history()]), /sk-first|private.test|sensitive raw body/);
	});

	it("keeps the 429 status and shows quota guidance without automatic probes", async () => {
		const f = fixture();
		f.add("sk-first");
		f.server.reply = () => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 });
		await f.run();
		assert.equal(f.sent.length, 1);
		assert.match(f.ui.errors.at(-1)!, /HTTP 429.*quota/);
	});

	it("copies the failed test selected in its notification even when a newer request has completed", async () => {
		const f = fixture();
		f.add("sk-first");
		f.server.reply = () =>
			new Response("private response", {
				status: 403,
				headers: { "x-request-id": "req_abcdef0123456789", "x-maas-request-id": "sk-invalid-trace" },
			});
		f.ui.onError = async (actions) => {
			f.server.reply = () => new Response(null, { status: 204 });
			await f.run();
			return actions.find((action) => action === "Copy Diagnostic Report");
		};
		await f.run();
		assert.deepEqual(f.ui.errorActions, [["Manage Models", "Copy Diagnostic Report"]]);
		assert.deepEqual(f.ui.commands, []);
		assert.equal(f.sent.length, 2);
		const { recent, failures } = f.history();
		assert.equal(recent.length, 2);
		assert.equal(recent[0].attempts[0].httpStatus, 204);
		assert.equal(failures[0].attempts[0].trace, "x-request-id=req_abcdef0123456789");
		assert.equal(f.copied.length, 1);
		assert.equal(f.copied[0], failures[0]);
		assert.doesNotMatch(JSON.stringify([f.copied, f.logs]), /sk-|private response|example.test/);
	});
	function sse(...events: unknown[]) {
		return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
			headers: { "Content-Type": "text/event-stream" },
		});
	}
	const name = "genstudio_probe";
	const call = { id: "tool_1", name, args: {} };
	const signed = { functionCall: call, thoughtSignature: "private-signature" };
	const thinking = { type: "thinking", thinking: "private-thought", signature: "private-signature" };
	const reasoning = { type: "reasoning", summary: [], encrypted_content: "private-encrypted" };
	const chatCall = { id: call.id, index: 0, type: "function", function: { name, arguments: "{}" } };
	const responsesCall = { type: "function_call", call_id: call.id, name, arguments: "{}" };
	const done = { type: "message_stop" };
	const toolUse = { type: "tool_use", id: call.id, name, input: {} };
	function chat(delta: object, finish_reason: string) {
		return { choices: [{ delta, finish_reason }] };
	}
	function blocks(...content: object[]) {
		return content.flatMap((content_block, index) => [
			{ type: "content_block_start", index, content_block },
			{ type: "content_block_stop", index },
		]);
	}
	function gemini(...parts: object[]) {
		return { candidates: [{ content: { parts }, finishReason: "STOP" }] };
	}
	function responses(...output: object[]) {
		return { type: "response.completed", response: { status: "completed", output } };
	}
	const probes = {
		openai: {
			model: "kimi-k3",
			first: () => sse(chat({ reasoning_content: "private-thought", tool_calls: [chatCall] }, "tool_calls")),
			result: (body: any) => body.messages[2].content,
			reply: (content: string) => sse(chat({ content }, "stop")),
			verify: (body: any) => {
				assert.deepEqual(body.messages[1].tool_calls, [{ id: call.id, type: "function", function: chatCall.function }]);
				assert.equal(body.messages[1].reasoning_content, "private-thought");
				assert.equal(body.messages[2].tool_call_id, call.id);
				assert.equal(body.messages[2].role, "tool");
			},
		},
		anthropic: {
			model: "glm-5.4",
			first: () => sse(...blocks(thinking, toolUse), done),
			result: (body: any) => body.messages[2].content[0].content,
			reply: (text: string) => sse(...blocks({ type: "text", text }), done),
			verify: (body: any) => {
				assert.deepEqual(body.messages[1].content, [thinking, toolUse]);
				assert.equal(body.messages[2].content[0].tool_use_id, call.id);
				assert.equal(body.messages[2].content[0].type, "tool_result");
			},
		},
		responses: {
			model: "test-responses",
			first: () => sse(responses(reasoning, responsesCall)),
			result: (body: any) => body.input[3].output,
			reply: (text: string) =>
				sse(responses({ type: "message", role: "assistant", content: [{ type: "output_text", text }] })),
			verify: (body: any) => {
				assert.equal(body.store, false);
				assert.deepEqual(body.input.slice(1, 3), [reasoning, responsesCall]);
				assert.equal(body.input[3].call_id, call.id);
				assert.equal(body.input[3].type, "function_call_output");
			},
		},
		vertex: {
			model: "gemini-4-argon",
			first: () => sse(gemini(signed)),
			result: (body: any) => body.contents[2].parts[0].functionResponse.response.content,
			reply: (text: string) => sse(gemini({ text })),
			verify: (body: any) => {
				assert.deepEqual(body.contents[1].parts, [signed]);
				assert.equal(body.contents[2].parts[0].functionResponse.id, call.id);
				assert.equal(body.contents[2].parts[0].functionResponse.name, name);
			},
		},
	};
	function toolTest(transport: ModelTransport) {
		const f = fixture();
		f.ui.tools = true;
		f.add("sk-test", transport, undefined, probes[transport].model);
		return f;
	}

	for (const disabled of [false, true]) {
		it(
			"uses the cloud DeepSeek 1017 Messages thinking policy for both tool probe requests, disabled=" + disabled,
			async () => {
				const f = fixture();
				delete f.settings.gatewayUrl;
				if (disabled) f.settings.disableThinkingForModels = ["deepseek-v4*"];
				f.ui.tools = true;
				f.add("sk-test", "anthropic", undefined, "deepseek-v4.1-flash-1017");
				const probe = probes.anthropic;
				f.server.reply = () => {
					if (f.sent.length === 1) return disabled ? sse(...blocks(toolUse), done) : probe.first();
					return probe.reply(probe.result(f.sent[1].body));
				};
				await f.run();
				assert.deepEqual(f.ui.errors, []);
				assert.equal(f.sent.length, 2);
				for (const { body } of f.sent) {
					assert.deepEqual(body.thinking, disabled ? { type: "disabled" } : { type: "enabled", budget_tokens: 1024 });
					assert.equal(body.max_tokens, disabled ? 1024 : 2048);
				}
				if (disabled) assert.deepEqual(f.sent[1].body.messages[1].content, [toolUse]);
				else probe.verify(f.sent[1].body);
			}
		);
	}

	for (const transport of Object.keys(probes) as ModelTransport[]) {
		it("verifies one simulated " + transport + " tool call, replay and exact result with two requests", async () => {
			const f = toolTest(transport);
			const probe = probes[transport];
			f.server.reply = () => {
				const response = f.sent.length === 1 ? probe.first() : probe.reply(probe.result(f.sent[1].body));
				response.headers.set("x-request-id", f.sent.length === 1 ? "req_aaaaaaaaaaaaaaaa" : "req_bbbbbbbbbbbbbbbb");
				return response;
			};
			await f.run();
			assert.match(f.ui.modals[0], /Test Tool Calling.*up to two requests.*charges.*No tools will run/);
			assert.deepEqual(f.ui.errors, []);
			assert.equal(f.sent.length, 2);
			assert.deepEqual(
				f.sent.map((s) => s.redirect),
				["error", "error"]
			);
			const [first, second] = f.sent;
			assert.deepEqual(first.body.tools, second.body.tools);
			assert.equal(first.body.tools.length, 1);
			assert.equal(first.url, second.url);
			assert.deepEqual(first.headers, second.headers);
			const code = probe.result(second.body);
			assert.match(code, /^[a-f0-9]{16}$/);
			assert.ok(!JSON.stringify(first.body).includes(code));
			probe.verify(second.body);
			assert.match(f.ui.info[0], /Tool calling succeeded/);
			assert.deepEqual(f.ui.commands, []);
			const { recent, failures } = f.history();
			assert.deepEqual(failures, []);
			assert.equal(recent.length, 1);
			const [report] = recent;
			assert.equal(report.kind, "tool_test");
			assert.equal(report.protocol, transport);
			assert.equal(report.outcome, "completed");
			assert.equal(report.usage.all.requests, 2);
			assert.equal(report.usage.retries.requests, 0);
			assert.equal(report.delivery.toolsSubmitted, 0);
			assert.deepEqual(
				report.attempts.map((a) => [a.trigger, a.httpStatus, a.trace, a.stream?.calls]),
				[
					["tool_call", 200, "x-request-id=req_aaaaaaaaaaaaaaaa", 1],
					["tool_result", 200, "x-request-id=req_bbbbbbbbbbbbbbbb", 0],
				]
			);
			assert.equal(report.attempts[1].stream?.textBytes, code.length);
			if (transport === "vertex") assert.equal(report.attempts[0].parsedGemini?.firstCallSigned, true);
			const serialized = JSON.stringify([f.ui, f.logs, report]);
			assert.doesNotMatch(serialized, /private-|sk-test|genstudio_probe|tool_1/);
			assert.ok(!serialized.includes(code));
		});
		it("rejects incomplete " + transport + " calls and results without retries", async () => {
			const f = toolTest(transport);
			f.server.reply = () => sse({ type: "ping" });
			await f.run();
			assert.equal(f.sent.length, 1);
			assert.match(f.ui.errors[0], /valid test tool call/);
			f.server.reply = () => (f.sent.length === 2 ? probes[transport].first() : sse({ type: "ping" }));
			await f.run();
			assert.equal(f.sent.length, 3);
			assert.match(f.ui.errors[1], /expected test result/);
			assert.deepEqual(f.ui.info, []);
			assert.ok(f.ui.errorActions.every((actions) => actions.includes("Copy Diagnostic Report")));
			assert.deepEqual(
				f.history().failures.map((r) => r.attempts.at(-1)?.trigger),
				["tool_result", "tool_call"]
			);
		});
	}

	it("keeps the single-request path and requires separate consent on an eligible model", async () => {
		const f = fixture();
		f.ui.tools = true;
		f.add("sk-test");
		const [node] = await f.nodes();
		await f.run({ ...node, toolCalling: true });
		assert.equal(f.sent.length, 0);
		assert.doesNotMatch(f.ui.modals[0], /Test Tool Calling/);
		f.add("sk-other", "openai", undefined, "test-tools");
		f.ui.pickIndex = 1;
		f.ui.approve = false;
		await f.run();
		assert.equal(f.sent.length, 0);
		f.ui.tools = false;
		f.ui.approve = true;
		await f.run();
		assert.equal(f.sent.length, 1);
		assert.equal(f.sent[0].body.tools, undefined);
		assert.equal(f.sent[0].body.model, "test-tools");
	});

	it("refuses multiple, unknown or malformed calls and missing or misplaced Gemini signatures", async () => {
		const f = toolTest("vertex");
		const other = { ...call, id: "tool_2" };
		for (const parts of [
			[signed, { functionCall: other }],
			[{ ...signed, functionCall: { ...call, name: "read_file" } }],
			[{ ...signed, functionCall: { ...call, args: { path: "private-path" } } }],
			[{ text: "private-reply" }],
			[{ functionCall: call }],
			[{ text: "private-reply", thoughtSignature: "private-signature" }, { functionCall: call }],
		]) {
			f.server.reply = () => sse(gemini(...parts));
			await f.run();
		}
		assert.equal(f.sent.length, 6);
		assert.equal(f.ui.errors.length, 6);
		assert.deepEqual(f.ui.info, []);
		assert.deepEqual(f.ui.commands, []);
		for (const message of f.ui.errors.slice(-2)) assert.match(message, /Gemini thought signature/);
		const [misplaced, missing] = f.history().failures;
		assert.equal(misplaced.errorCode, "GEMINI_SIGNATURE_ON_OTHER_PART");
		assert.equal(missing.errorCode, "GEMINI_SIGNATURE_MISSING");
		assert.equal(misplaced.attempts[0].stream?.signatureElsewhere, true);
		assert.doesNotMatch(JSON.stringify([f.ui, f.logs, f.history()]), /private-|sk-test|read_file/);
	});

	it("keeps the 429 diagnosis on either tool probe request without retrying or disclosing the error", async () => {
		const f = toolTest("openai");
		f.ui.onError = async (actions) => actions.find((action) => action === "Copy Diagnostic Report");
		f.server.reply = () =>
			Response.json({ error: { code: "insufficient_funds", message: "private-hint" } }, { status: 429 });
		await f.run();
		assert.equal(f.sent.length, 1);
		assert.match(f.ui.errors[0], /HTTP 429.*balance and quota/);
		f.server.reply = () =>
			f.sent.length === 2
				? probes.openai.first()
				: Response.json({ error: { message: "Private-hint: quota exceeded, resets in one minute" } }, { status: 429 });
		await f.run();
		assert.equal(f.sent.length, 3);
		assert.match(f.ui.errors[1], /HTTP 429.*Rate limit/);
		assert.deepEqual(
			f.copied.map((r) => [r.errorCode, r.attempts.at(-1)?.trigger, r.attempts.at(-1)?.httpStatus]),
			[
				["HTTP", "tool_call", 429],
				["HTTP", "tool_result", 429],
			]
		);
		assert.doesNotMatch(JSON.stringify([f.ui, f.logs, f.copied]), /private-|insufficient_funds|sk-test/i);
	});

	it("refuses a wrong result, a second tool call, or HTTP rejection and never sends a third request", async () => {
		const f = toolTest("responses");
		f.ui.onError = async (actions) => actions.find((action) => action === "Copy Diagnostic Report");
		for (const reply of [
			() => probes.responses.reply("private-wrong-code"),
			probes.responses.first,
			() => new Response("private-error", { status: 400 }),
		]) {
			f.server.reply = () => (f.sent.length % 2 ? probes.responses.first() : reply());
			await f.run();
		}
		assert.equal(f.sent.length, 6);
		assert.deepEqual(f.ui.info, []);
		assert.equal(f.ui.errors.length, 3);
		assert.match(f.ui.errors[0], /expected test result/);
		assert.match(f.ui.errors[1], /expected test result/);
		assert.match(f.ui.errors[2], /HTTP 400/);
		assert.deepEqual(
			f.copied.map((r) => [r.errorCode, r.attempts[1].httpStatus, r.attempts[1].outcome]),
			[
				["TEST_TOOL_RESULT_INVALID", 200, "failed"],
				["TEST_TOOL_RESULT_INVALID", 200, "failed"],
				["HTTP", 400, "failed"],
			]
		);
		assert.equal(f.copied[0].attempts[0].outcome, "completed");
		assert.equal(f.copied[0].attempts[1].stream?.terminal, "response.completed");
		assert.equal(f.copied[2].attempts[1].stream, undefined);
		assert.doesNotMatch(JSON.stringify([f.ui, f.logs, f.copied]), /private-|sk-test|tool_1/);
	});

	for (const scenario of ["unsigned", "signature only"] as const) {
		it("follows the Claude chat replay policy when testing a tool with " + scenario + " thinking", async () => {
			const f = fixture();
			f.settings.gatewayUrl = "https://cloud.infini-ai.com/maas";
			f.ui.tools = true;
			f.add("sk-test", "anthropic", undefined, "claude-opus-5-5");
			const block = scenario === "unsigned" ? { ...thinking, signature: undefined } : { ...thinking, thinking: "" };
			f.server.reply = () =>
				f.sent.length === 1
					? sse(...blocks(block, toolUse), done)
					: probes.anthropic.reply(probes.anthropic.result(f.sent[1].body));
			await f.run();
			assert.deepEqual(f.ui.errors, []);
			assert.equal(f.sent.length, 2);
			const history = f.sent[1].body.messages;
			assert.deepEqual(history[1].content, scenario === "unsigned" ? [toolUse] : [block, toolUse]);
			assert.equal(history[2].content[0].tool_use_id, call.id);
			assert.doesNotMatch(JSON.stringify([f.ui, f.history(), f.logs]), /private-signature|private-thought/);
		});
	}

	it("rejects synthesized IDs and truncated Messages, even when a stop event follows", async () => {
		for (const transport of ["openai", "anthropic"] as const) {
			const f = toolTest(transport);
			f.server.reply = () =>
				transport === "openai"
					? sse(chat({ tool_calls: [{ ...chatCall, id: undefined }] }, "tool_calls"))
					: sse(...blocks({ ...toolUse, id: undefined }), done);
			await f.run();
			assert.equal(f.sent.length, 1);
			assert.match(f.ui.errors[0], /valid test tool call/);
			assert.equal(f.history().failures[0].errorCode, "TEST_TOOL_CALL_INVALID");
		}
		const f = toolTest("anthropic");
		f.server.reply = () =>
			sse(...blocks(toolUse), { type: "message_delta", delta: { stop_reason: "max_tokens" } }, done);
		await f.run();
		assert.equal(f.sent.length, 1);
		assert.match(f.ui.errors[0], /valid test tool call/);
	});

	async function withProbeDeadlines(test: (deadlines: number[]) => Promise<void>) {
		const schedule = globalThis.setTimeout;
		const deadlines: number[] = [];
		try {
			// Advance only the fetch deadlines. A simulated slow fetch waits for its real AbortSignal.
			globalThis.setTimeout = Object.assign((callback: () => void, ms?: number) => {
				if (ms === 60_000 || ms === 30_000) {
					deadlines.push(ms);
					return schedule(callback, 0);
				}
				return schedule(callback, ms);
			}, schedule);
			await test(deadlines);
		} finally {
			globalThis.setTimeout = schedule;
		}
	}

	it("identifies the first tool request stalling before headers, during SSE or while reading a 429", async () => {
		await withProbeDeadlines(async (deadlines) => {
			const cases = [
				["waiting_headers", undefined, /No HTTP response headers/],
				["waiting_first_event", ": heartbeat\n\ndata: {", /no complete streaming event/],
				["streaming", 'data: {"choices":[{"delta":{"reasoning_content":"private-thought"}}]}\n\n', /stream started/],
				["after_terminal", "data: [DONE]\n\n", /end marker/],
				["response_body", '{"error":"private-error', /HTTP 429.*reading the response/],
			] as const;
			for (const [phase, partial, notice] of cases) {
				const f = toolTest("openai");
				f.ui.onError = async (actions) => actions.find((action) => action === "Copy Diagnostic Report");
				globalThis.fetch = async (_, init) => {
					const signal = init!.signal!;
					if (partial === undefined)
						return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
					const stream = new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(partial));
							signal.addEventListener("abort", () => controller.error(signal.reason));
						},
					});
					return new Response(stream, {
						status: phase === "response_body" ? 429 : 200,
						headers: { "x-request-id": "req_abcdef0123456789" },
					});
				};
				await f.run();
				const [report] = f.copied;
				assert.equal(report.attempts.length, 1);
				const [attempt] = report.attempts;
				assert.equal(attempt.trigger, "tool_call");
				assert.equal(attempt.errorCode, "TIMEOUT");
				assert.deepEqual(attempt.timeout, { phase, limitMs: 30_000 });
				assert.equal(attempt.trace, partial === undefined ? undefined : "x-request-id=req_abcdef0123456789");
				assert.equal(attempt.headersMs === undefined, partial === undefined);
				const observed = phase === "streaming" || phase === "after_terminal";
				assert.equal(attempt.stream?.firstEventMs !== undefined, observed);
				assert.equal(attempt.stream?.lastEventMs, attempt.stream?.firstEventMs);
				assert.match(f.ui.errors[0], /Requesting the tool call.*30 seconds.*No request was retried/);
				assert.match(f.ui.errors[0], notice);
				assert.doesNotMatch(JSON.stringify([f.ui, f.logs, report]), /private-|sk-test|example.test/);
			}
			assert.deepEqual(
				deadlines,
				cases.map(() => 30_000)
			);
		});
	});

	it("limits each Gemini tool request to 60 seconds and other probes to 30, with no timeout retries", async () => {
		await withProbeDeadlines(async (deadlines) => {
			for (const transport of ["vertex", "responses"] as const) {
				const f = toolTest(transport);
				let count = 0;
				globalThis.fetch = async (_, init) => {
					count++;
					if (count === 1) return probes[transport].first();
					// Cover both a stalled stream after headers and a timeout before headers arrive.
					if (transport === "vertex") {
						const stream = new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('data: {"usageMetadata":{"promptTokenCount":42}}\n\n'));
								init?.signal?.addEventListener("abort", () => controller.error(new Error("private-error")), {
									once: true,
								});
							},
						});
						return new Response(stream, { headers: { "x-request-id": "req_abcdef0123456789" } });
					}
					return new Promise<Response>((_, reject) =>
						init?.signal?.addEventListener("abort", () => reject(new Error("private-error")), { once: true })
					);
				};
				await f.run();
				assert.equal(count, 2);
				assert.deepEqual(f.ui.info, []);
				assert.match(
					f.ui.errors[0],
					transport === "vertex" ? /60 seconds.*No request was retried/ : /30 seconds.*No request was retried/
				);
				const { recent, failures } = f.history();
				assert.equal(recent.length, 1);
				assert.equal(failures[0].errorCode, "TIMEOUT");
				assert.equal(failures[0].usage.retries.requests, 0);
				assert.match(f.ui.errors[0], /Returning the tool result/);
				assert.equal(failures[0].attempts[0].timeout, undefined);
				assert.deepEqual(
					failures[0].attempts[1].timeout,
					transport === "vertex"
						? { phase: "streaming", limitMs: 60_000 }
						: { phase: "waiting_headers", limitMs: 30_000 }
				);
				assert.deepEqual(
					failures[0].attempts.map((a) => [a.trigger, a.httpStatus, a.outcome, a.errorCode]),
					[
						["tool_call", 200, "completed", undefined],
						["tool_result", transport === "vertex" ? 200 : undefined, "failed", "TIMEOUT"],
					]
				);
				if (transport === "vertex") {
					assert.equal(failures[0].attempts[1].trace, "x-request-id=req_abcdef0123456789");
					assert.equal(failures[0].usage.failed.inputTokens, 42);
				}
				assert.deepEqual(f.ui.errorActions, [["Copy Diagnostic Report"]]);
				assert.doesNotMatch(JSON.stringify([f.ui, f.logs, failures]), /private-|sk-test/);
			}
			assert.deepEqual(deadlines, [60_000, 60_000, 30_000, 30_000]);
		});
	});

	it("honors cancellation between steps and stale model selections", async () => {
		const f = toolTest("openai");
		f.server.reply = () => {
			f.token.isCancellationRequested = true;
			return probes.openai.first();
		};
		await f.run();
		assert.equal(f.sent.length, 1);
		f.token.isCancellationRequested = false;
		f.ui.onConfirm = () => {
			f.settings.gatewayUrl = "https://changed.test";
		};
		await f.run();
		assert.equal(f.sent.length, 1);
		assert.equal(f.ui.warnings.length, 1);
		assert.deepEqual([f.ui.info, f.ui.errors], [[], []]);
		const { recent, failures } = f.history();
		assert.equal(recent.length, 1);
		assert.equal(recent[0].errorCode, "CANCELLED");
		assert.equal(recent[0].attempts.length, 1);
		assert.deepEqual(failures, []);
	});
});
