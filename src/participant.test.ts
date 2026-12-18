import assert from "assert/strict";

const Module = require("module") as any;

class TestCancellationError extends Error {
	constructor() {
		super("Canceled");
		this.name = "CancellationError";
	}
}

function loadParticipant() {
	const originalLoad = Module._load;
	let capturedHandler: any;
	const vscodeMock = {
		CancellationError: TestCancellationError,
		ThemeIcon: class {
			constructor(readonly id: string) {}
		},
		l10n: {
			t: (message: string, ...args: unknown[]) =>
				args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])),
		},
		workspace: {
			getConfiguration: () => ({
				get: (_key: string, defaultValue?: unknown) => defaultValue,
			}),
		},
		chat: {
			createChatParticipant: (id: string, handler: any) => {
				capturedHandler = handler;
				return { id, dispose() {} };
			},
		},
	};
	delete require.cache[require.resolve("./participant")];
	delete require.cache[require.resolve("./utils")];
	delete require.cache[require.resolve("./thinkingMode")];
	const hookedLoad = (request: string, parent: unknown, isMain: boolean) => {
		if (request === "vscode") {
			return vscodeMock;
		}
		return originalLoad(request, parent, isMain);
	};
	Module._load = hookedLoad;
	try {
		return {
			module: require("./participant") as typeof import("./participant"),
			getHandler: () => capturedHandler,
			// Runs fn with the vscode mock hooked so lazy `require("vscode")`
			// calls inside handlers (e.g. thinkingMode) resolve to the mock.
			withMock: async <T>(fn: () => Promise<T> | T): Promise<T> => {
				Module._load = hookedLoad;
				try {
					return await fn();
				} finally {
					Module._load = originalLoad;
				}
			},
		};
	} finally {
		Module._load = originalLoad;
	}
}

function stream() {
	const chunks: string[] = [];
	return {
		chunks,
		stream: {
			markdown: (value: string) => chunks.push(value),
		},
	};
}

function token() {
	return {
		isCancellationRequested: false,
		onCancellationRequested: () => ({ dispose() {} }),
	};
}

describe("chat participant", () => {
	it("reports sanitized doctor output", async () => {
		const loaded = loadParticipant();
		const participant = loaded.module.registerGenStudioChatParticipant(
			{
				getDiagnostics: async () => ({
					vscodeVersion: "1.117.0",
					providerGroupCount: 1,
					modelCount: 2,
					discoveryStats: {
						rawModelCount: 5,
						chatModelCount: 2,
						nonChatModelCount: 2,
						unknownModelTypeCount: 1,
						malformedModelCount: 0,
						duplicateModelCount: 0,
						liveOutputLimitCount: 2,
					},
					routeConfigCount: 3,
					exactModelRouteOverrideCount: 2,
					cacheAgeMs: 1500,
					modelDiscoveryUrl: "https://cloud.infini-ai.com/maas/v1/models",
					lastError: "authorization: Bearer secret-token",
					groups: [
						{
							name: "GenStudio",
							modelCount: 2,
							lastError: "authorization: Bearer secret-token",
						},
					],
				}),
			} as any,
			{ appendLine() {} } as any
		) as any;

		const out = stream();
		await loaded.withMock(() => loaded.getHandler()({ command: "doctor", prompt: "" }, {}, out.stream, token()));

		assert.equal(participant.id, "infiniai");
		assert.equal(participant.iconPath.id, "sparkle");
		assert.match(out.chunks[0], /GenStudio Doctor/);
		assert.match(out.chunks[0], /localEncrypted.*Encrypted replay history/);
		assert.match(out.chunks[0], /Provider groups: 1/);
		assert.match(out.chunks[0], /Discovery summary: 5 rows; 2 chat-eligible; 2 non-chat filtered/);
		assert.match(out.chunks[0], /Route overrides: 3/);
		assert.match(out.chunks[0], /Exact model route overrides: 2/);
		assert.match(out.chunks[0], /\[REDACTED\]/);
		assert.doesNotMatch(out.chunks[0], /secret-token/);
	});

	it("reports the active memory fallback when encrypted storage is unavailable", async () => {
		const loaded = loadParticipant();
		loaded.module.registerGenStudioChatParticipant(
			{ getDiagnostics: async () => ({ groups: [] }) } as any,
			{ appendLine() {} } as any,
			() => "memory"
		);
		const out = stream();
		await loaded.withMock(() => loaded.getHandler()({ command: "doctor", prompt: "" }, {}, out.stream, token()));
		assert.match(out.chunks[0], /memory.*lost on reload/);
		assert.doesNotMatch(out.chunks[0], /localEncrypted/);
	});

	it("describes the latest outgoing body separately from stream success and local storage", async () => {
		const loaded = loadParticipant();
		const last = {
			model: "kimi-k3",
			protocol: "Chat Completions",
			delivery: "failed",
			createdAt: 1,
			identified: true,
			coverage: "complete",
			ordinary: { included: 2, eligible: 2 },
			tools: { included: 1, eligible: 1 },
			empty: 1,
		};
		loaded.module.registerGenStudioChatParticipant(
			{
				getDiagnostics: async () => ({
					groups: [],
					latestReplay: {
						...last,
						delivery: "completed",
						identified: false,
						coverage: "none",
						ordinary: undefined,
						tools: { included: 0, eligible: 0 },
					},
					lastHistoryReplay: last,
					stale: true,
				}),
			} as any,
			{ appendLine() {} } as any
		);
		const out = stream();
		await loaded.withMock(() => loaded.getHandler()({ command: "doctor", prompt: "" }, {}, out.stream, token()));
		assert.match(out.chunks[0], /Session identity unavailable/);
		assert.match(out.chunks[0], /Using cached model information/);
		assert.match(
			out.chunks[0],
			/Latest request with assistant history[\s\S]*Request failed[\s\S]*Replies without tools: 2\/2[\s\S]*Tool turns: 1\/1/
		);
		assert.match(out.chunks[0], /original response .*: 1/);
		assert.match(out.chunks[0], /do not confirm/);
	});
	it("refreshes and lists models", async () => {
		const loaded = loadParticipant();
		let refreshValue: boolean | undefined;
		loaded.module.registerGenStudioChatParticipant(
			{
				getModelDescriptions: async (refresh: boolean) => {
					refreshValue = refresh;
					return [
						{
							id: "model-a",
							group: "GenStudio",
							transport: "anthropic",
							routeSource: "metadata",
							toolCalling: true,
							imageInput: false,
							maxInputTokens: 1000,
							maxOutputTokens: 100,
						},
					];
				},
			} as any,
			{ appendLine() {} } as any
		);

		const out = stream();
		await loaded.getHandler()({ command: "models", prompt: "refresh" }, {}, out.stream, token());

		assert.equal(refreshValue, true);
		assert.match(out.chunks[0], /GenStudio Models/);
		assert.match(out.chunks[0], /model-a/);
		assert.match(out.chunks[0], /anthropic/);
		assert.match(out.chunks[0], /metadata/);
	});

	it("shows command help by default", async () => {
		const loaded = loadParticipant();
		loaded.module.registerGenStudioChatParticipant({} as any, { appendLine() {} } as any);

		const out = stream();
		await loaded.getHandler()({ command: undefined, prompt: "" }, {}, out.stream, token());

		assert.match(out.chunks[0], /\/doctor/);
		assert.match(out.chunks[0], /\/models refresh/);
		assert.match(out.chunks[0], /\/test/);
	});
});
