// One instance per simulated restart. No API credentials in argv, the environment
// or on disk. The caller supplies visible history via an anonymous pipe.
const host = require("./provider.cjs");

async function invoke({ baseUrl, workspace, servingWindow, key, apiKey, id, history, hostThinking, steps }) {
	const { cloudMessagesModel, cloudChatModels } = await import("./mock-server/index.mjs");
	if (id === cloudMessagesModel || cloudChatModels.includes(id)) {
		// Exercise the real cloud policy. Never send even the temporary nonce to the network.
		const localFetch = globalThis.fetch;
		const endpoint = id === cloudMessagesModel ? "/v1/messages" : "/v1/chat/completions";
		const routes = new Map(
			["/v1/models", endpoint].map((path) => ["https://cloud.infini-ai.com/maas" + path, baseUrl + path])
		);
		globalThis.fetch = (url, init) => {
			const local = routes.get(String(url));
			if (!local) throw Error("Unexpected cloud endpoint");
			return localFetch(local, { ...init, redirect: "error" });
		};
		host.workspace.getConfiguration = () => ({ get: (_, fallback) => fallback, inspect: () => ({}) });
	}
	const summary = (turn) => ["synthetic " + turn, " 推理 "];
	const restore = host.historyReader(history, hostThinking, summary);
	const { vscode, provider, models, token, dispose } = await host.openProvider({
		baseUrl,
		workspace,
		servingWindow,
		key: Buffer.from(key, "base64"),
		apiKey,
	});
	const model = models.find((m) => m.id === id);
	const tools = [
		{
			name: "read_marker",
			description: "Read a marker from the numbered test record",
			inputSchema: {
				type: "object",
				properties: { record: { type: "integer", description: "Compute the record number from the request" } },
				required: ["record"],
			},
		},
	];
	try {
		for (const step of steps) {
			if (step.reset) history = [];
			const input = step.result
				? { kind: "result", value: step.result, callId: history.at(-1).parts.find((p) => p.kind === "call").callId }
				: { kind: "text", value: step.prompt };
			history.push({ role: 1, parts: [input] });
			const parts = [];
			const thinking = [];
			const report = (part) => {
				if (hostThinking && part instanceof vscode.LanguageModelThinkingPart) thinking.push(part.value);
				if (part instanceof vscode.LanguageModelTextPart) parts.push({ kind: "text", value: part.value });
				if (part instanceof vscode.LanguageModelToolCallPart)
					parts.push({ kind: "call", callId: part.callId, name: part.name, input: part.input });
			};
			const options = {
				toolMode: 1,
				tools: step.tool || step.result ? tools : [],
				modelOptions: { _conversationId: step.session, _enableThinking: true },
			};
			await provider.provideLanguageModelChatResponse(model, history.map(restore), options, { report }, token);
			if (hostThinking && !step.reset && thinking.flat().join("") !== summary((history.length + 1) / 2).join(""))
				throw Error("thinking");
			const calls = parts.filter((p) => p.kind === "call");
			const answer = parts
				.filter((p) => p.kind === "text")
				.map((p) => p.value)
				.join("");
			if (hostThinking && answer !== (step.answer ?? "")) throw Error("answer");
			if (step.tool) {
				if (calls.length !== 1 || calls[0].name !== "read_marker" || !Number.isInteger(calls[0].input.record))
					throw Error("tool");
			} else if (calls.length || !answer.trim() || (step.check && !answer.includes(step.check))) throw Error("answer");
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
	const result = await invoke(JSON.parse(input));
	process.stdout.write(JSON.stringify(result));
})().catch((e) => {
	// Return a closed set of fault codes. Never send exception text or payloads to reports.
	const code = ["tool", "answer", "thinking"].includes(e.message)
		? e.message
		: e.name === "ProviderProtocolError" && e.message.includes("without active tool_use")
			? "tool-fragment"
			: ["ProviderProtocolError", "StreamParseError", "HttpError", "NetworkError", "RequestTimeoutError"].includes(
						e.name
				  )
				? e.name
				: e.message?.startsWith("Reasoning cannot be resumed")
					? "preflight"
					: e.message === "Model discovery timed out"
						? "discovery"
						: "provider";
	process.stderr.write(code);
	process.exitCode = 1;
});
