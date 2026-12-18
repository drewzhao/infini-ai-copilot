import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chatFixture } from "../fixtures/chat-completions/index.mjs";
import { messagesFixture } from "../fixtures/messages/index.mjs";
import { readTurn, verifyHistory } from "../wire-verifier/index.mjs";

export const models = ["kimi-k3", "kimi-k3.1-pro", "deepseek-v4.1-flash-1214", "glm-5.3", "glm-5.4"];
export const protocolFor = (id) => (id.startsWith("glm-") ? "messages" : "chat");
export function catalog(ids) {
	return {
		object: "list",
		data: ids.map((id) => ({
			object: "model",
			id,
			model_type: "大语言模型",
			supported_protocols: [protocolFor(id) === "messages" ? "messages" : "chat-completions"],
			protocol_capabilities: {
				[protocolFor(id) === "messages" ? "messages" : "chat-completions"]: { tool_calling: true, reasoning: true },
			},
			context_length: 131072,
			max_output_length: 8192,
		})),
	};
}

// Bind to loopback. The host only ever receives a temporary nonce. The real key
// is used solely for the allowlisted GenStudio URLs and never sent on redirects.
export async function listen(dispatch, ids = models) {
	const apiKey = randomUUID();
	const server = createServer(async (req, res) => {
		try {
			if (req.headers.authorization !== "Bearer " + apiKey) return res.writeHead(403).end();
			if (req.method === "GET" && req.url === "/v1/models") {
				res.setHeader("Content-Type", "application/json");
				return res.end(JSON.stringify(catalog(ids)));
			}
			if (req.method !== "POST" || !["/v1/chat/completions", "/v1/messages"].includes(req.url))
				return res.writeHead(404).end();
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const raw = Buffer.concat(chunks);
			const body = JSON.parse(raw);
			if (!ids.includes(body.model) || !body.stream) return res.writeHead(400).end();
			const sse = await dispatch(req.url, raw, body);
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			// Exercise incremental decoding, including multibyte data.
			const bytes = Buffer.from(sse);
			for (let i = 0; i < bytes.length; i += 71) res.write(bytes.subarray(i, i + 71));
			res.end();
		} catch {
			res.writeHead(422).end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		baseUrl: "http://127.0.0.1:" + server.address().port,
		apiKey,
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}

export async function forward(path, raw) {
	if (!["/v1/chat/completions", "/v1/messages"].includes(path)) throw Error("Unexpected endpoint");
	const key = process.env.GENSTUDIO_API_KEY;
	if (!key) throw Error("Missing credential");
	const response = await fetch("https://cloud.infini-ai.com/maas" + path, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(100000),
		body: raw,
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer " + key,
			...(path === "/v1/messages" ? { "anthropic-version": "2023-06-01", "x-api-key": key } : {}),
		},
	});
	return { status: response.status, sse: response.ok ? await response.text() : "" };
}

export async function testServer({ id, live, steps }) {
	const ledger = [],
		checks = [];
	let error,
		turn = 0;
	const protocol = protocolFor(id);
	const fixture = protocol === "chat" ? chatFixture : messagesFixture;
	const server = await listen(async (path, raw, body) => {
		const step = steps[turn++];
		if (!step || body.model !== id || path !== (protocol === "chat" ? "/v1/chat/completions" : "/v1/messages")) {
			error = "Unexpected model, protocol, retry or request count";
			throw Error(error);
		}
		if (step.reset) ledger.length = 0;
		const counts = verifyHistory(body.messages, protocol, ledger);
		checks.push({ step: step.name, ...counts });
		if (counts.turnErrors) {
			error = "Outbound history mismatch";
			throw Error(error);
		}
		let sse;
		if (live) {
			error = "GenStudio unavailable";
			const response = await forward(path, raw);
			if (response.status !== 200) {
				error = "GenStudio HTTP " + response.status;
				throw Error(error);
			}
			sse = response.sse;
			error = undefined;
		} else sse = fixture({ ...step, turn });
		error = "Invalid or incomplete stream";
		const result = readTurn(sse, protocol);
		error = undefined;
		ledger.push(result);
		return sse;
	});
	return {
		...server,
		checks,
		get error() {
			return error;
		},
	};
}
