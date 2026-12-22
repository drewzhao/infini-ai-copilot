import assert from "assert/strict";
import type { ReplaySnapshot } from "./replayDiagnostics";
import type { buildDiagnosticsReport } from "./diagnostics";

type Snapshot = Parameters<typeof buildDiagnosticsReport>[0];
const baseline: Snapshot = {
	vscodeVersion: "1.151.0",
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
	stale: true,
	routeConfigCount: 3,
	exactModelRouteOverrideCount: 2,
	cacheAgeMs: 1500,
	modelDiscoveryUrl: "cloud.infini-ai.com/maas/v1/models",
	groups: [{ name: "Personal", modelCount: 2, cacheAgeMs: 1500 }],
};

const last: ReplaySnapshot = {
	model: "model-a",
	protocol: "Chat Completions",
	delivery: "failed",
	createdAt: 1,
	identified: true,
	thinking: "automatic",
	coverage: "complete",
	ordinary: { included: 2, eligible: 2 },
	tools: { included: 1, eligible: 1 },
	empty: 1,
};

const stats = { entryCount: 4, totalBytes: 2048, pendingCount: 0 };

function loadDiagnostics(extra = {}) {
	const Module = require("module");
	const originalLoad = Module._load;
	const path = require.resolve("./diagnostics");
	const mock = {
		l10n: {
			t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])),
		},
		...extra,
	};
	Module._load = (request: string, ...args: unknown[]) => {
		if (request === "vscode") return mock;
		if (request === "./windowReplay") return { copilotReplayStore: { stats: () => stats } };
		return originalLoad(request, ...args);
	};
	const original = require.cache[path];
	delete require.cache[path];
	try {
		return require(path) as typeof import("./diagnostics");
	} finally {
		Module._load = originalLoad;
		if (original) require.cache[path] = original;
		else delete require.cache[path];
	}
}

describe("GenStudio diagnostics", () => {
	const { buildDiagnosticsReport } = loadDiagnostics();
	const report = (changes: Partial<Snapshot> = {}) =>
		buildDiagnosticsReport({ ...baseline, ...changes }, "localEncrypted", stats, "0.7.0");
	it("reports discovery, routes and actual storage separately from request history", () => {
		const text = report();
		assert.match(text, /GenStudio 0\.7\.0 · VS Code 1\.151\.0/);
		assert.match(text, /Provider groups: 1/);
		assert.match(text, /Default discovery endpoint: GenStudio Cloud/);
		assert.match(text, /Discovery summary: 5 rows · 2 chat-eligible · 2 non-chat filtered/);
		assert.match(text, /Using cached model information/);
		assert.match(text, /Route overrides: 3/);
		assert.match(text, /Exact model route overrides: 2/);
		assert.match(text, /Cache age: 2s/);
		assert.match(text, /localEncrypted.*Encrypted replay history/);
		assert.match(text, /Entries: 4 \(2 KB\)/);
		assert.match(text, /No replay diagnostics yet/);
		assert.match(text, /Refresh Models/);
	});
	it("never includes raw errors, endpoint details, group labels, credentials or bodies", () => {
		const latestReplay = {
			...last,
			model: "vendor/sk-sensitive",
			prompt: "sensitive",
			reasoning_content: "sensitive",
			encrypted_content: "sensitive",
			sessionId: "sensitive",
		};
		const text = report({
			modelDiscoveryUrl: "sensitive.internal/tenant?apiKey=sk-sensitive",
			lastError: "Authorization: Bearer sensitive",
			groups: [{ name: "sensitive", modelCount: 0, lastError: "sensitive" }],
			latestReplay,
		});
		assert.match(text, /Default discovery endpoint: Custom/);
		assert.match(text, /Last discovery error: unknown/);
		assert.doesNotMatch(text, /sensitive|Authorization|Bearer|internal|sk-/i);
	});
	it("distinguishes unavailable data from an empty cache and suggests the next step", () => {
		const text = buildDiagnosticsReport(
			{
				...baseline,
				stale: false,
				groups: [],
				providerGroupCount: 0,
				cacheAgeMs: undefined,
				modelCount: 0,
				discoveryStats: undefined,
			},
			"memory",
			stats,
			"0.7.0"
		);
		assert.match(text, /Cache age: Unavailable/);
		assert.match(text, /Open VS Code Manage Models/);
		assert.match(text, /memory.*lost on reload/);
		assert.doesNotMatch(text, /localEncrypted|Discovery summary/);
		assert.match(report({ lastError: "auth" }), /Verify model access/);
	});
	it("distinguishes a new request from the latest history and sent reasoning from response success", () => {
		const text = report({
			latestReplay: {
				...last,
				protocol: "Responses",
				delivery: "completed",
				identified: false,
				coverage: "none",
				ordinary: undefined,
				tools: { included: 0, eligible: 0 },
				empty: 0,
			},
			lastHistoryReplay: last,
		});
		assert.match(
			text,
			/Latest request in this window[\s\S]*Responses[\s\S]*Response completed[\s\S]*Session identity unavailable/
		);
		assert.match(
			text,
			/Latest request with assistant history[\s\S]*Chat Completions[\s\S]*Request failed[\s\S]*Replies without tools: 2\/2[\s\S]*Tool turns: 1\/1/
		);
		assert.match(text, /another chat or a background task/);
		assert.match(text, /original response .*: 1/);
		assert.match(text, /do not confirm/);
	});
	it("labels both encrypted and plaintext Responses reasoning and reports partial and missing coverage", () => {
		const text = report({
			latestReplay: { ...last, protocol: "Responses", coverage: "partial", ordinary: { included: 1, eligible: 3 } },
		});
		assert.match(text, /Responses turns with encrypted_content or reasoning_text in the request/);
		assert.match(text, /Replies without tools: 1\/3/);
		assert.match(text, /neither encrypted_content nor reasoning_text \(excluded\): 1/);
		assert.doesNotMatch(text, /Thinking blocks with/);
		const missing = report({
			latestReplay: { ...last, coverage: "missing", tools: { included: 0, eligible: 2 }, ordinary: undefined },
		});
		assert.match(missing, /Tool turns: 0\/2/);
		assert.doesNotMatch(missing, /encrypted_content|reasoning_text/);
	});
	it("reports Gemini signature coverage for the actual retry and keeps summaries out of the report", () => {
		const text = report({
			latestReplay: {
				...last,
				protocol: "Gemini",
				coverage: "partial",
				ordinary: { included: 1, eligible: 2 },
				omittedEmptySignatures: 1,
			},
		});
		assert.match(text, /Gemini turns with a thoughtSignature/);
		assert.match(text, /Replies without tools: 1\/2/);
		assert.match(text, /Tool turns: 1\/1/);
		assert.match(text, /retry omitted 1 empty text signatures/);
		assert.match(text, /without an original signature/);
		assert.doesNotMatch(text, /encrypted_content|earlier rejection/);
	});
	it("distinguishes Gemini signatures skipped before sending from omissions on a new retry", () => {
		const latestReplay: ReplaySnapshot = {
			...last,
			protocol: "Gemini",
			coverage: "partial",
			ordinary: { included: 1, eligible: 3 },
			skippedRejectedSignatures: 2,
		};
		const first = report({ latestReplay });
		assert.match(first, /signatures skipped after an earlier rejection in this chat \(2\)/);
		assert.doesNotMatch(first, /service rejected empty text|retry omitted/i);
		const retried = report({
			latestReplay: { ...latestReplay, ordinary: { included: 0, eligible: 3 }, omittedEmptySignatures: 1 },
		});
		assert.match(retried, /signatures skipped after an earlier rejection in this chat \(2\)/);
		assert.match(retried, /retry omitted 1 empty text signatures/);
	});
	it("separates signed Messages blocks from tool turn coverage", () => {
		const text = report({
			latestReplay: {
				...last,
				protocol: "Messages",
				signatureOnlyBlocks: 1,
				signedThinkingBlocks: { included: 2, eligible: 3 },
			},
		});
		assert.match(text, /Signed thinking blocks with empty text: 1/);
		assert.match(text, /Thinking blocks with both text and a signature: 2\/3/);
		assert.match(text, /Tool turns: 1\/1/);
		assert.doesNotMatch(text, /encrypted_content/);
	});
	it("limits Messages coverage claims to the turns measured by the replay policy", () => {
		const text = report({ latestReplay: { ...last, protocol: "Messages", ordinary: undefined } });
		assert.match(text, /Replies without tools are outside the replay scope/);
		assert.match(text, /Tool turns: 1\/1/);
		assert.match(text, /Turns without a replayable thinking block \(excluded\): 1/);
		assert.doesNotMatch(text, /All eligible turns|Replies without tools:/);
	});
	it("does not claim a blocked request was sent or that unidentified replay was complete", () => {
		const blocked = { ...last, protocol: "Messages" as const, delivery: "blocked" as const };
		const text = report({ latestReplay: blocked, lastHistoryReplay: blocked });
		assert.match(text, /Messages[\s\S]*Not sent/);
		assert.doesNotMatch(text, /Reasoning in the request body|Latest request with assistant history|do not confirm/);
		const unknown = report({ latestReplay: { ...last, identified: false } });
		assert.doesNotMatch(unknown, /All eligible turns|2\/2/);
	});

	it("opens a read-only virtual document, refreshes it from local metadata, and disposes registration", async () => {
		let command!: () => Promise<void>;
		let content!: (uri: string, token: unknown) => Promise<string | undefined>;
		let requested = 0;
		let disposed = 0;
		const dispose = () => disposed++;
		const uri = { scheme: "genstudio-diagnostics", toString: () => "genstudio-diagnostics:/report.txt" };
		let refreshed = 0;
		const { registerDiagnostics } = loadDiagnostics({
			Uri: { from: () => uri },
			CancellationError: class extends Error {},
			Disposable: {
				from: (...items: { dispose(): void }[]) => ({ dispose: () => items.forEach((item) => item.dispose()) }),
			},
			EventEmitter: class {
				event = () => {};
				dispose = dispose;
				fire = () => refreshed++;
			},
			commands: {
				registerCommand(id: string, handler: typeof command) {
					assert.equal(id, "genstudio.showDiagnostics");
					command = handler;
					return { dispose };
				},
			},
			workspace: {
				registerTextDocumentContentProvider(scheme: string, provider: any) {
					assert.equal(scheme, uri.scheme);
					assert.ok(provider.onDidChange);
					content = provider.provideTextDocumentContent;
					return { dispose };
				},
				openTextDocument: async (target: typeof uri) => {
					assert.equal(target, uri);
					return { uri };
				},
			},
			window: { showTextDocument: async (report: { uri: typeof uri }) => assert.equal(report.uri, uri) },
		});
		const registration = registerDiagnostics(
			{
				getDiagnostics: async () => {
					if (++requested > 1) throw new Error("sensitive");
					return baseline;
				},
			},
			() => "memory",
			"0.7.0"
		);
		try {
			await command();
			assert.equal(await content("other", {}), undefined);
			assert.equal(requested, 0);
			assert.match((await content(uri.toString(), {}))!, /memory.*lost on reload/);
			await command();
			assert.ok(refreshed > 0);
			const next = await content(uri.toString(), {});
			assert.match(next!, /Diagnostics unavailable/);
			assert.doesNotMatch(next!, /sensitive/);
		} finally {
			registration.dispose();
		}
		assert.equal(disposed, 3);
	});
});
