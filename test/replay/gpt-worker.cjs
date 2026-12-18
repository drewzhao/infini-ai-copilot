// New process on each restart. Only visible conversation parts can pass in
// through stdin. Use the same provider and encrypted store as the extension.
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const host = require("./provider.cjs");

async function invoke({ baseUrl, workspace, servingWindow, key, apiKey, id, history, steps, defaults }) {
	if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) throw Error("relay");
	// Intercept fetch after route resolution. Never give the worker a real key.
	const config = { retry: { enabled: false } };
	if (!defaults) {
		config.modelRoutes = [{ pattern: id, transport: "responses" }];
		config.toolCallingModels = [id];
	}
	host.workspace.getConfiguration = (section) => ({
		get: (name, fallback) => (section === "genstudio" ? config[name] : undefined) ?? fallback,
		inspect: (name) => ({ globalValue: section === "genstudio" ? config[name] : undefined }),
	});
	const send = global.fetch;
	global.fetch = (url, options) => {
		const target = new URL(url);
		if (
			target.origin !== "https://cloud.infini-ai.com" ||
			target.search ||
			!["/maas/v1/models", "/maas/v1/responses"].includes(target.pathname)
		)
			throw Error("route");
		return send(baseUrl + target.pathname, { ...options, redirect: "error" });
	};
	const { vscode, provider, models, token, dispose } = await host.openProvider({
		baseUrl,
		workspace,
		servingWindow,
		key: Buffer.from(key, "base64"),
		apiKey,
	});
	try {
		const model = models.find((m) => m.id === id);
		if (!model?.capabilities?.toolCalling) throw Error("eligibility");
		if (defaults) {
			const row = (await provider.getModelDescriptions(false, token)).find((m) => m.id === id);
			if (row?.transport !== "responses" || row.routeSource === "user" || !row.toolCalling) throw Error("eligibility");
		}
		const tool = {
			name: "read_marker",
			description: "Read a synthetic local test file by record number.",
			inputSchema: {
				type: "object",
				properties: { record: { type: "integer" } },
				required: ["record"],
				additionalProperties: false,
			},
		};
		const restore = ({ role, parts }) => ({
			role,
			content: parts.map((p) => {
				if (p.kind === "call") return new vscode.LanguageModelToolCallPart(p.callId, p.name, p.input);
				const text = new vscode.LanguageModelTextPart(p.value);
				return p.kind === "result" ? new vscode.LanguageModelToolResultPart(p.callId, [text]) : text;
			}),
		});
		for (const step of steps) {
			if (step.name === "new") history = [];
			let input = { kind: "text", value: step.prompt };
			if (step.name === "result") {
				const call = history.at(-1).parts.find((p) => p.kind === "call");
				// No model-supplied filenames are used to access the file system.
				if (call?.name !== "read_marker" || call.input?.record !== 281) throw Error("call");
				input = { kind: "result", callId: call.callId, value: await readFile(join(workspace, "281.txt"), "utf8") };
			}
			history.push({ role: 1, parts: [input] });
			const parts = [];
			const options = {
				modelOptions: { _conversationId: step.session, _enableThinking: true },
				tools: step.name === "call" || step.name === "result" ? [tool] : [],
				toolMode:
					step.name === "call" && !defaults
						? vscode.LanguageModelChatToolMode.Required
						: vscode.LanguageModelChatToolMode.Auto,
			};
			await provider.provideLanguageModelChatResponse(
				model,
				history.map(restore),
				options,
				{
					report(part) {
						if (part instanceof vscode.LanguageModelTextPart) parts.push({ kind: "text", value: part.value });
						else if (part instanceof vscode.LanguageModelToolCallPart)
							parts.push({ kind: "call", callId: part.callId, name: part.name, input: part.input });
						else throw Error("private");
					},
				},
				token
			);
			const calls = parts.filter((p) => p.kind === "call");
			if (step.name === "call") {
				if (calls.length !== 1) throw Error("call");
			} else {
				const text = parts
					.filter((p) => p.kind === "text")
					.map((p) => p.value)
					.join("")
					.trim();
				if (calls.length || !text || (step.expected && text !== step.expected)) throw Error("answer");
			}
			history.push({ role: 2, parts });
		}
		return history;
	} finally {
		dispose();
	}
}

(async () => {
	let input = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) input += chunk;
	process.stdout.write(JSON.stringify(await invoke(JSON.parse(input))));
})().catch((e) => {
	// Do not emit exception bodies, provider output, or local paths.
	const known = ["relay", "eligibility", "call", "answer", "private"];
	process.stderr.write(
		known.includes(e.message)
			? e.message
			: ["StreamParseError", "HttpError", "NetworkError"].includes(e.name)
				? e.name
				: "provider"
	);
	process.exitCode = 1;
});
