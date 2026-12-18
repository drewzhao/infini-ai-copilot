import assert from "assert/strict";

const Module = require("module") as any;

interface UsageRecordForTest {
	readonly ts: number;
	readonly modelId: string;
	readonly transport: string;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cachedTokens?: number;
}

function loadUsageDashboard(options: { warningResult?: string } = {}) {
	const originalLoad = Module._load;
	const warningCalls: unknown[][] = [];
	const downloads: string[] = [];
	const stateUpdates: Array<{ key: string; value: unknown }> = [];
	const vscodeMock = {
		Disposable: {
			from: (...items: Array<{ dispose?: () => void }>) => ({
				dispose() {
					for (const item of items) {
						item.dispose?.();
					}
				},
			}),
		},
		Uri: {
			file: (path: string) => ({ fsPath: path }),
		},
		l10n: {
			t: (message: string, ...args: unknown[]) =>
				args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])),
		},
		window: {
			onDidChangeActiveColorTheme: () => ({ dispose() {} }),
			showInformationMessage: async () => undefined,
			showSaveDialog: async () => ({}),
			showWarningMessage: async (...args: unknown[]) => {
				warningCalls.push(args);
				return options.warningResult;
			},
			registerWebviewViewProvider: () => ({ dispose() {} }),
		},
		workspace: {
			fs: {
				writeFile: async (_uri: unknown, data: Uint8Array) => {
					downloads.push(Buffer.from(data).toString("utf8"));
				},
			},
		},
	};

	delete require.cache[require.resolve("./views/usageDashboard")];
	Module._load = (request: string, parent: unknown, isMain: boolean) => {
		if (request === "vscode") {
			return vscodeMock;
		}
		return originalLoad(request, parent, isMain);
	};

	try {
		const usageDashboard = require("./views/usageDashboard") as typeof import("./views/usageDashboard");
		return {
			module: usageDashboard,
			warningCalls,
			stateUpdates,
			downloads,
			createProvider(initialRecords: UsageRecordForTest[] = []) {
				const context = {
					globalState: {
						get: () => initialRecords,
						update: async (key: string, value: unknown) => {
							stateUpdates.push({ key, value });
						},
					},
				};
				const provider = {
					onDidConsumeUsage: () => ({ dispose() {} }),
				};
				return new usageDashboard.GenStudioUsageDashboardProvider(context as any, provider as any);
			},
		};
	} finally {
		Module._load = originalLoad;
	}
}

describe("usage dashboard", () => {
	const sampleRecords: UsageRecordForTest[] = [
		{
			ts: 1,
			modelId: "model-a",
			transport: "openai",
			inputTokens: 10,
			outputTokens: 5,
		},
	];

	it("confirms reset in the extension host before clearing local usage", async () => {
		const loaded = loadUsageDashboard({ warningResult: "Reset" });
		const dashboard = loaded.createProvider(sampleRecords);

		await (dashboard as any).handleMessage({ type: "reset" });

		assert.equal(loaded.warningCalls.length, 1);
		assert.equal(loaded.warningCalls[0][0], "Clear all locally recorded usage data?");
		assert.deepEqual(loaded.warningCalls[0][1], { modal: true });
		assert.equal(loaded.warningCalls[0][2], "Reset");
		assert.deepEqual(loaded.stateUpdates, [{ key: "infiniai.usageRecords.v1", value: [] }]);
	});

	it("keeps local usage when reset confirmation is cancelled", async () => {
		const loaded = loadUsageDashboard();
		const dashboard = loaded.createProvider(sampleRecords);

		await (dashboard as any).handleMessage({ type: "reset" });

		assert.equal(loaded.warningCalls.length, 1);
		assert.deepEqual(loaded.stateUpdates, []);
	});

	it("posts reset from the button without relying on browser confirm", () => {
		const loaded = loadUsageDashboard();
		const dashboard = loaded.createProvider();
		const html = (dashboard as any).renderHtml({ cspSource: "vscode-test" });

		assert.match(html, /vscode\.postMessage\(\{ type: 'reset' \}\)/);
		assert.doesNotMatch(html, /\bconfirm\(/);
	});

	it("totals reads by route and excludes incomplete legacy Messages counters from the ratio", async () => {
		const loaded = loadUsageDashboard();
		const dashboard = loaded.createProvider([{ ...sampleRecords[0], transport: "anthropic", cachedTokens: 5 }]) as any;
		dashboard.handleUsage({
			timestamp: 2,
			modelId: "model-a",
			transport: "anthropic",
			inputTokens: 100,
			cachedTokens: 50,
			cacheWriteTokens: 30,
			outputTokens: 7,
			ttftMs: 8,
		});
		dashboard.handleUsage({
			timestamp: 3,
			modelId: "model-a",
			transport: "openai",
			inputTokens: 400,
			cachedTokens: 0,
			outputTokens: 11,
			ttftMs: 20,
		});
		const reopened = loaded.createProvider(loaded.stateUpdates.at(-1)!.value as UsageRecordForTest[]) as any;
		const data = reopened.summarize(reopened._records);
		assert.equal(data.byModel.length, 2);
		assert.equal(data.byModel[0].transport, "openai");
		assert.equal(data.byModel[1].input, 115);
		assert.equal(data.byModel[1].readShare, 0.5);
		assert.equal(data.total.readShare, 0.1);
		assert.equal(data.total.written, 30);
		assert.equal(data.total.meanTtftMs, 14);
		assert.equal(data.total.covered, 2);
		assert.equal(data.total.requests, 3);
		await reopened.handleMessage({ type: "export" });
		const csv = loaded.downloads[0];
		assert.match(csv, /cache_write_tokens,uncached_input_tokens,cache_read_share,ttft_ms/);
		assert.match(csv, /,anthropic,15,5,5,,,,\n/);
		assert.match(csv, /,anthropic,100,7,50,30,50,0.5,8\n/);
		assert.match(csv, /,openai,400,11,0,,400,0,20\n/);
	});

	it("sends only usage fields to the sidebar and escapes spreadsheet formulas in model labels", async () => {
		const loaded = loadUsageDashboard();
		const dashboard = loaded.createProvider() as any;
		let message: any;
		dashboard._view = {
			webview: {
				postMessage: (data: unknown) => {
					message = data;
				},
			},
		};
		dashboard.handleUsage({
			timestamp: 1,
			modelId: "=sum(1,1)",
			transport: "openai",
			inputTokens: 4,
			outputTokens: 2,
			reasoning_content: "PRIVATE",
		});
		assert.equal(message.records[0].cached, undefined);
		assert.equal(message.records[0].readShare, undefined);
		assert.equal(JSON.stringify(message).includes("PRIVATE"), false);
		const html = dashboard.renderHtml({ cspSource: "vscode-test" });
		assert.doesNotMatch(html, /innerHTML/);
		assert.match(html, /labels\.coverage/);
		await dashboard.handleMessage({ type: "export" });
		assert.match(loaded.downloads[0], /"'=sum\(1,1\)"/);
	});
});
