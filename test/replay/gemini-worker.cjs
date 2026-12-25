// Simulate only the editor. The parent owns the network and the real API key.
// Each fresh process receives the visible transcript, never prior native parts.
const { once } = require("node:events");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const host = require("./provider.cjs");

async function invoke({ workspace, servingWindow, key, apiKey, id, history, hostThinking, steps, session, live }) {
	// The parent permits a second POST only after a recognized HTTP 400
	// and verifies the exact empty-text omission before sending it.
	const config = { retry: { enabled: true, max_attempts: 2 } };
	if (!live) {
		config.modelRoutes = [{ pattern: id, transport: "vertex" }];
		config.toolCallingModels = [id];
	}
	host.workspace.getConfiguration = (section) => ({
		get: (name, fallback) => (section === "genstudio" ? config[name] : undefined) ?? fallback,
		inspect: (name) => ({ globalValue: section === "genstudio" ? config[name] : undefined }),
	});
	global.fetch = async (url, options = {}) => {
		const headers = new Headers(options.headers);
		if (headers.get("authorization") !== "Bearer " + apiKey) throw Error("authorization");
		const reply = once(process, "message");
		process.send({
			request: true,
			url: String(url),
			method: options.method ?? "GET",
			sessionId: headers.get("session-id"),
			raw: options.body,
		});
		const [{ text, type, status = 200 }] = await reply;
		return new Response(text, { status, headers: { "content-type": type } });
	};
	const summary = () => ["Display", " only"];
	const restore = host.historyReader(history, hostThinking, summary);
	const { vscode, provider, models, token, dispose } = await host.openProvider({
		baseUrl: "http://127.0.0.1:1",
		workspace,
		servingWindow,
		key: Buffer.from(key, "base64"),
		apiKey,
	});
	try {
		const model = models.find((m) => m.id === id);
		const row = (await provider.getModelDescriptions(false, token)).find((m) => m.id === id);
		if (!model?.capabilities?.toolCalling || row?.transport !== "vertex" || (live && row.routeSource === "user"))
			throw Error("eligibility");

		const usage = [];
		provider.onDidConsumeUsage(({ transport, inputTokens, outputTokens, cachedTokens }) =>
			usage.push({ transport, inputTokens, outputTokens, cachedTokens })
		);
		const tools = ["north", "south"].map((side) => ({
			name: "read_" + side,
			description: "Read the requested record in the " + side + " file. Returns that record's unique marker.",
			inputSchema: {
				type: "object",
				properties: { record: { type: "integer" } },
				required: ["record"],
				additionalProperties: false,
			},
		}));
		for (const step of steps) {
			let inputs = [{ kind: "text", value: step.prompt }];
			if (!step.prompt) {
				const calls = history.at(-1).parts.filter((p) => p.kind === "call");
				if (!calls.length || new Set(calls.map((p) => p.callId)).size !== calls.length) throw Error("call");
				// Complete the parallel reads out of order. Never let the model
				// select a filesystem path. The ledger verifies native result order.
				inputs = await Promise.all(
					calls.reverse().map(async ({ callId, name, input }) => {
						let file;
						if (name === "read_north" && input.record === 1) file = "first.txt";
						if (name === "read_north" && input.record === 2) file = "north.txt";
						if (name === "read_south" && input.record === 3) file = "south.txt";
						if (!file || !callId) throw Error("call");
						return { kind: "result", callId, value: await readFile(join(workspace, file), "utf8") };
					})
				);
			}
			history.push({ role: 1, parts: inputs });
			const parts = [];
			const thinking = [];
			await provider.provideLanguageModelChatResponse(
				model,
				history.map(restore),
				{
					tools,
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelOptions: { _conversationId: session, _enableThinking: true },
				},
				{
					report(part) {
						if (hostThinking && part instanceof vscode.LanguageModelThinkingPart) thinking.push(part.value);
						else if (part instanceof vscode.LanguageModelTextPart) parts.push({ kind: "text", value: part.value });
						else if (part instanceof vscode.LanguageModelToolCallPart)
							parts.push({ kind: "call", callId: part.callId, name: part.name, input: part.input });
						else throw Error("private");
					},
				},
				token
			);
			if (hostThinking && thinking.flat().join("") !== summary().join("")) throw Error("thinking");
			if (!parts.length) throw Error("empty");
			history.push({ role: 2, parts });
		}
		return { history, usage };
	} finally {
		dispose();
	}
}

process.once("message", async (input) => {
	try {
		process.send(await invoke(input));
	} catch (e) {
		const known = ["authorization", "eligibility", "call", "empty", "private", "thinking"];
		process.send({ error: known.includes(e.message) ? e.message : "provider" });
	} finally {
		process.disconnect();
	}
});
