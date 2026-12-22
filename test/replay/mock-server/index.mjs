import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chatFixture } from "../fixtures/chat-completions/index.mjs";
import { messagesFixture } from "../fixtures/messages/index.mjs";
import { readTurn, verifyHistory } from "../wire-verifier/index.mjs";

export const models = ["kimi-k3", "kimi-k3.1-pro", "deepseek-v4.1-flash-1214", "glm-5.3", "glm-5.4"];
// Stable/interactive tests configure a private loopback deployment. Only the
// provider workers can emulate cloud defaults while keeping all I/O on loopback.
export const cloudMessagesModel = "deepseek-v4.1-flash-1017";
export const cloudChatModels = ["deepseek-v4.1-flash", "deepseek-v4-pro-0813", "deepseek-v4-pro", "mimo-v2.6-pro", "qwen4-max"];
export const providerModels = [...models, cloudMessagesModel, ...cloudChatModels];
export const protocolFor = (id) => (id.startsWith("glm-") || id === cloudMessagesModel ? "messages" : "chat");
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
			const sessionId = req.headers["session-id"];
			if (sessionId !== undefined && !isAffinityId(sessionId)) return res.writeHead(400).end();
			const sse = await dispatch(req.url, raw, body, sessionId);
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

export async function forward(path, raw, sessionId) {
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
			...(sessionId ? { "session-id": sessionId } : {}),
			...(path === "/v1/messages" ? { "anthropic-version": "2023-06-01", "x-api-key": key } : {}),
		},
	});
	return { status: response.status, sse: response.ok ? await response.text() : "" };
}

const isAffinityId = (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);

// The workers restart in separate processes. Compare identifiers in memory only.
export function affinityVerifier() {
	let previous;
	return (session, cache, fresh) => {
		if (!isAffinityId(session) || (cache !== undefined && (!isAffinityId(cache) || cache === session))) return false;
		if (previous) {
			const sessionChanged = session !== previous.session;
			const cacheChanged = cache !== previous.cache;
			if (sessionChanged !== fresh || cacheChanged !== (fresh && cache !== undefined)) return false;
			if (Boolean(previous.cache) !== Boolean(cache)) return false;
		}
		previous = { session, cache };
		return true;
	};
}

export async function testServer({ id, live, steps }) {
	const ledger = [],
		checks = [];
	let error,
		turn = 0;
	const protocol = protocolFor(id);
	const fixture = protocol === "chat" ? chatFixture : messagesFixture;
	const checkAffinity = affinityVerifier();
	const server = await listen(async (path, raw, body, sessionId) => {
		const step = steps[turn++];
		if (!step || body.model !== id || path !== (protocol === "chat" ? "/v1/chat/completions" : "/v1/messages")) {
			error = "Unexpected model, protocol, retry or request count";
			throw Error(error);
		}
		const enabled = id === "qwen4-max"
			? body.enable_thinking === true && body.preserve_thinking === true && body.thinking === undefined
			: body.thinking?.type === "enabled";
		if (cloudChatModels.includes(id) && !enabled) {
			error = "Expected thinking enabled by default";
			throw Error(error);
		}
		if (body.prompt_cache_key !== undefined || !checkAffinity(sessionId, undefined, !!step.reset)) {
			error = "Unexpected session affinity";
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
			const response = await forward(path, raw, sessionId);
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
	}, [id]);
	return {
		...server,
		checks,
		get error() {
			return error;
		},
	};
}
