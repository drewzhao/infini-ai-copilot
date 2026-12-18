// VS Code's extension test entrypoint. Calls only public Stable extension APIs.
// The session hint is supplied by this synthetic *caller*, not inferred from the UI.
const vscode = require("vscode");
const { writeFile } = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");

exports.run = async () => {
	const { ids, round, resultFile, apiKey, cacheRoot, secret } = JSON.parse(process.env.GENSTUDIO_REPLAY_HOST);
	const ext = vscode.extensions.getExtension("drewzhao.infiniai-copilot");
	if (!ext || ext.packageJSON.enabledApiProposals?.length)
		throw Error("Missing development extension or unsupported manifest");
	await ext.activate();
	let models = [];
	const select = (id) => models.find((m) => m.id === id || m.id.endsWith("/" + id));
	const all = () => ids.every((id) => select(id));
	for (let i = 0; i < 20; i++) {
		models = await vscode.lm.selectChatModels({ vendor: "infiniai" });
		if (all()) break;
		await delay(200);
	}
	const path = all() ? "registry" : "provider-fallback";
	const tokenSource = new vscode.CancellationTokenSource();
	let provider;
	const { thinkingReplayStore } = require("../../out/thinkingReplayStore");
	const diagnostics = { path, storage: "extension", loaded: thinkingReplayStore.stats().entryCount };
	if (path === "provider-fallback") {
		// Some Stable hosts hide the model registry when not signed in. Use
		// the same provider class with a separate temporary encrypted store.
		// VS Code storageMainService forces in-memory storage in extension tests.
		// Inject the same random test secret only in this isolated fallback path.
		const { openReplayStorage } = require("../../out/replayEncryption");
		const storage = await openReplayStorage(
			cacheRoot,
			"localEncrypted",
			{
				get: async () => secret,
				store: async () => {
					throw Error("Missing synthetic key");
				},
			},
			() => {
				throw Error("Test storage failed");
			}
		);
		await thinkingReplayStore.initialize(storage);
		Object.assign(diagnostics, {
			storage: "synthetic-secret",
			storageMode: storage.mode,
			cacheRoot,
			loaded: thinkingReplayStore.stats().entryCount,
		});
		console.log("Replay host storage", diagnostics);
		console.log("No matching registry entry. Running direct provider check. Picker support unverified.");
		const { GenStudioChatModelProvider } = require("../../out/provider");
		provider = new GenStudioChatModelProvider("genstudio-host-test", { show() {}, hide() {} }, { appendLine() {} });
		for (let i = 0; i < 50; i++) {
			models = await provider.provideLanguageModelChatInformation(
				{ silent: true, configuration: { apiKey } },
				tokenSource.token
			);
			if (all()) break;
			await delay(100);
		}
	}
	try {
		const { User, Assistant } = vscode.LanguageModelChatMessage;
		const marker = "local-marker";
		const tool = {
			name: "read_marker",
			description: "Return the test file marker",
			inputSchema: { type: "object", properties: { record: { type: "integer" } }, required: ["record"] },
		};
		for (const id of ids) {
			const model = select(id);
			if (!model) throw Error("No test model in Stable language model registry");
			const history = [];
			const ask = async (tools = [], session = "test-session") => {
				const options = {
					modelOptions: { _conversationId: session },
					tools,
					toolMode: vscode.LanguageModelChatToolMode.Auto,
				};
				const parts = [];
				const report = (part) => {
					if (part instanceof vscode.LanguageModelTextPart || part instanceof vscode.LanguageModelToolCallPart)
						parts.push(part);
				};
				if (provider) {
					await provider.provideLanguageModelChatResponse(model, history, options, { report }, tokenSource.token);
				} else {
					const res = await model.sendRequest(history, options, tokenSource.token);
					for await (const part of res.stream) report(part);
				}
				if (!parts.length) throw Error("Missing model output");
				return parts;
			};
			history.push(User("What is 37 times 19 minus 22?"));
			history.push(Assistant(round === 0 ? await ask() : "681"));
			history.push(User("Call read_marker now."));
			const callId = "call_abcdefghijklmno_2";
			const calls =
				round === 0
					? await ask([tool])
					: [new vscode.LanguageModelToolCallPart(callId, "read_marker", { record: 281 })];
			if (!calls.some((c) => c.callId === callId && c.name === "read_marker")) throw Error("Missing tool invocation");
			history.push(
				Assistant(calls),
				User([new vscode.LanguageModelToolResultPart(callId, [new vscode.LanguageModelTextPart(marker)])])
			);
			history.push(Assistant(round === 0 ? await ask([tool]) : marker));
			if (round > 0) {
				for (let i = 1; i < round; i++) history.push(User("Repeat marker"), Assistant(marker));
				history.push(User("Repeat marker"));
				const parts = await ask();
				if (parts.map((p) => p.value).join("") !== marker) throw Error("Did not receive expected synthetic answer");
			}
		}
	} finally {
		provider?.dispose();
		tokenSource.dispose();
	}
	diagnostics.saved = thinkingReplayStore.stats().entryCount;
	await writeFile(resultFile, JSON.stringify({ version: vscode.version, pid: process.pid, path, diagnostics }), {
		flag: "wx",
		mode: 0o600,
	});
};
