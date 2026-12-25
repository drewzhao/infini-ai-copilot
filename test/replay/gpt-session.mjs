// End-to-end provider acceptance with a synthetic editor host. No VS Code
// configuration changes. Only the parent harness may access GenStudio.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { report, simulatedHarness } from "./reports/index.mjs";
import { affinityVerifier } from "./mock-server/index.mjs";

const fixtureId = "example-reasoner";
const digest = (item) => createHash("sha256").update(JSON.stringify(item)).digest("hex");

function worker(input) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [fileURLToPath(new URL("./gpt-worker.cjs", import.meta.url))], {
			env: {},
			stdio: "pipe",
			timeout: 450000,
		});
		let out = "",
			err = "";
		child.stdout.setEncoding("utf8").on("data", (s) => (out += s));
		child.stderr.setEncoding("utf8").on("data", (s) => (err += s));
		child.once("error", () => reject(Error("Worker launch failed")));
		child.stdin.on("error", () => reject(Error("Worker pipe closed")));
		child.once("close", (code) => {
			if (code !== 0) {
				const known = [
					"relay",
					"eligibility",
					"call",
					"answer",
					"private",
					"StreamParseError",
					"HttpError",
					"NetworkError",
				];
				return reject(Error(known.includes(err) ? err : "worker"));
			}
			try {
				resolve(JSON.parse(out));
			} catch {
				reject(Error("Worker output malformed"));
			}
		});
		child.stdin.end(JSON.stringify(input));
	});
}

function batches(marker) {
	const session = randomUUID();
	const resume = () => [
		{
			name: "resume",
			session,
			prompt: "Repeat just the exact marker the tool returned. No formatting.",
			expected: marker,
		},
	];
	return [
		[
			{
				name: "ordinary",
				session,
				prompt: "What is 37 times 19 minus 22? Return only the decimal integer.",
				expected: "681",
			},
			{
				name: "call",
				session,
				prompt:
					"Compute (73 * 119 + 86 * 31 - 105) modulo 997. Call read_marker once with that record number, then respond with only the exact file marker, without formatting.",
			},
			{ name: "result", session, expected: marker },
		],
		resume(),
		resume(),
		[
			...resume(),
			{ name: "new", session: randomUUID(), prompt: "What is 6 plus 8? Reply with only the integer.", expected: "14" },
		],
	];
}

function fixture(step, turn, model) {
	const output = [
		{
			type: "reasoning",
			id: "rs_" + turn,
			encrypted_content: "opaque-" + turn,
			summary: [{ type: "summary_text", text: "synthetic summary " + turn }],
		},
		step.name === "call"
			? {
					type: "function_call",
					id: "fc_" + turn,
					call_id: "call_" + turn,
					name: "read_marker",
					arguments: '{"record":281}',
					status: "completed",
				}
			: {
					type: "message",
					id: "msg_" + turn,
					role: "assistant",
					status: "completed",
					phase: "final_answer",
					content: [{ type: "output_text", text: step.expected, annotations: [] }],
				},
	];
	const frame = (type, payload) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...payload }) + "\n\n";
	const delta =
		step.name === "call"
			? frame("response.function_call_arguments.delta", { delta: '{"record":281}' })
			: frame("response.output_text.delta", { delta: step.expected });
	return (
		frame("response.created", {}) +
		delta +
		frame("response.completed", { response: { status: "completed", model, output } })
	);
}

// Independently validate each complete ordered input, including user messages,
// full original output items, function IDs, and exact file contents. Only counts
// enter reports. Digests are never sent to the extension or persisted.
export function responsesLedger() {
	const items = [];
	let callId;
	function remember(item, category) {
		items.push({ hash: digest(item), category, encrypted: item.type === "reasoning" && !!item.encrypted_content });
	}
	return {
		check(input, step) {
			if (step.name === "new") items.length = 0;
			remember(
				step.name === "result"
					? { type: "function_call_output", call_id: callId, output: step.expected }
					: { role: "user", content: step.prompt }
			);
			const hashes = input.map(digest);
			const indexMatches = items.map(({ hash }, i) => hash === hashes[i]);
			const counts = {
				step: step.name,
				ordinary: 0,
				tool: 0,
				empty: 0,
				expected: 0,
				matched: 0,
				unexpected: 0,
				turnErrors: 0,
				signatures: 0,
				expectedItems: items.length,
				matchedItems: indexMatches.filter(Boolean).length,
			};
			for (const [i, item] of items.entries()) {
				if (item.category === "empty") counts.empty++;
				if (!item.encrypted) continue;
				counts.expected++;
				counts[item.category]++;
				if (indexMatches[i]) counts.matched++;
			}
			counts.unexpected = input.filter((x) => x.type === "reasoning" && !!x.encrypted_content).length - counts.matched;
			if (hashes.length !== items.length || counts.matchedItems !== items.length) counts.turnErrors++;
			return counts;
		},
		record(sse, step) {
			let output;
			for (const line of sse.split(/\r?\n/)) {
				if (!line.startsWith("data:")) continue;
				const data = line.slice(5).trim();
				if (!data || data === "[DONE]") continue;
				const event = JSON.parse(data);
				if (event.error || ["error", "response.failed", "response.incomplete"].includes(event.type))
					throw Error("stream");
				if (event.type === "response.completed") {
					if (output || event.response.status !== "completed") throw Error("terminal");
					output = event.response.output;
				}
			}
			if (!Array.isArray(output) || !output.length) throw Error("output");
			const calls = output.filter((x) => x.type === "function_call");
			if (step.name === "call") {
				if (calls.length !== 1 || calls[0].name !== "read_marker" || !calls[0].call_id) throw Error("call");
				let args;
				try {
					args = JSON.parse(calls[0].arguments);
				} catch {
					throw Error("call");
				}
				if (args?.record !== 281 || Object.keys(args).length !== 1) throw Error("call");
				callId = calls[0].call_id;
			} else if (calls.length) throw Error("unexpected call");
			const hasCipher = output.some((x) => x.type === "reasoning" && !!x.encrypted_content);
			for (const [index, item] of output.entries())
				remember(item, !hasCipher && !index ? "empty" : calls.length ? "tool" : "ordinary");
		},
	};
}

async function forward(path, raw, sessionId) {
	const response = await fetch("https://cloud.infini-ai.com" + path, {
		method: raw ? "POST" : "GET",
		redirect: "error",
		signal: AbortSignal.timeout(120000),
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer " + process.env.GENSTUDIO_API_KEY,
			...(sessionId ? { "session-id": sessionId } : {}),
		},
		body: raw,
	});
	if (!response.ok) return { status: response.status };
	return { status: 200, text: await response.text() };
}

export async function runResponses({ live = false, hostThinking, model, defaults = false } = {}) {
	if (live && hostThinking) throw Error("Offline fixture only");
	const id = live || defaults ? model?.trim() : fixtureId;
	if (!id || id.includes("*")) throw Error("Pass an exact --model ID.");
	if (live && !process.env.GENSTUDIO_API_KEY) throw Error("Set GENSTUDIO_API_KEY before --live.");
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-responses-"));
	const apiKey = randomUUID(),
		key = randomBytes(32).toString("base64");
	const marker = randomBytes(8).toString("hex");
	const rounds = batches(marker),
		steps = rounds.flat(),
		ledger = responsesLedger();
	const result = {
		id,
		protocol: "responses",
		configuration: defaults ? "defaults" : "overrides",
		requestedRestarts: 3,
		completedRestarts: 0,
		checks: [],
		discoveries: 0,
		completed: 0,
		complete: false,
	};
	let error;
	const checkAffinity = affinityVerifier();
	const server = createServer(async (req, res) => {
		try {
			if (req.headers.authorization !== "Bearer " + apiKey) return res.writeHead(403).end();
			if (req.method === "GET" && req.url === "/maas/v1/models" && result.discoveries < rounds.length) {
				error = "Model discovery failed";
				// The synthetic model has no protocol or tool capability metadata.
				let row = { id, object: "model", model_type: "大语言模型" };
				if (live) {
					const response = await forward(req.url);
					if (response.status !== 200) throw Error();
					row = JSON.parse(response.text).data.find((m) => m.id === id);
					if (!row) throw Error();
				}
				result.discoveries++;
				error = undefined;
				res.writeHead(200, { "Content-Type": "application/json" });
				return res.end(JSON.stringify({ object: "list", data: [row] }));
			}
			error = "Unexpected route or request body";
			if (req.method !== "POST" || req.url !== "/maas/v1/responses") throw Error();
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const raw = Buffer.concat(chunks),
				body = JSON.parse(raw);
			const step = steps[result.checks.length];
			if (
				!step ||
				body.model !== id ||
				body.stream !== true ||
				body.store !== false ||
				"previous_response_id" in body ||
				(step.name === "call" &&
					(body.tool_choice !== (defaults ? "auto" : "required") ||
						body.tools?.length !== 1 ||
						body.tools[0].name !== "read_marker")) ||
				!body.include?.includes("reasoning.encrypted_content")
			)
				throw Error();
			error = "Unexpected session affinity";
			const sessionId = req.headers["session-id"];
			if (!checkAffinity(sessionId, body.prompt_cache_key, step.name === "new")) throw Error();
			error = "Ordered history or tool result mismatch";
			const check = ledger.check(body.input, step);
			result.checks.push(check);
			if (check.turnErrors) throw Error();
			error = "GenStudio unavailable";
			const response = live
				? await forward(req.url, raw, sessionId)
				: { status: 200, text: fixture(step, result.checks.length, id) };
			if (response.status !== 200) {
				error = "GenStudio HTTP " + response.status;
				throw Error();
			}
			error = "Invalid or incomplete Responses stream";
			try {
				ledger.record(response.text, step);
			} catch (err) {
				if (err.message === "call") error = "Missing or incorrect tool call";
				if (err.message === "unexpected call") error = "Unexpected additional tool call";
				throw err;
			}
			result.completed++;
			error = undefined;
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			const bytes = Buffer.from(response.text);
			for (let i = 0; i < bytes.length; i += 71) res.write(bytes.subarray(i, i + 71));
			res.end();
		} catch {
			res.writeHead(422).end();
		}
	});
	try {
		await writeFile(join(workspace, "281.txt"), marker, { mode: 0o600 });
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const baseUrl = "http://127.0.0.1:" + server.address().port;
		let history = [];
		for (const [i, batch] of rounds.entries()) {
			history = await worker({
				baseUrl,
				workspace,
				servingWindow: i % 2 ? "B" : "A",
				key,
				apiKey,
				id,
				history,
				hostThinking,
				steps: batch,
				defaults,
			});
			result.completedRestarts = i;
		}
		result.complete = result.completed === steps.length && result.discoveries === rounds.length;
	} catch (e) {
		result.error = error ?? e.message;
	} finally {
		server.close();
		server.closeAllConnections();
		await rm(workspace, { recursive: true, force: true });
	}
	return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({
		options: {
			"dry-run": { type: "boolean" },
			live: { type: "boolean" },
			defaults: { type: "boolean" },
			model: { type: "string" },
			report: { type: "string" },
		},
	});
	if (!values.live || values["dry-run"]) {
		console.log(
			"Dry run. --live --model ID [--defaults] [--report PATH] sends 4 GET /maas/v1/models and 7 billable POST /maas/v1/responses to cloud.infini-ai.com. Synthetic host, three provider process restarts."
		);
	} else {
		const result = await runResponses({ live: true, model: values.model, defaults: values.defaults });
		await report("genstudio-provider-responses", [result], values.report, { harness: simulatedHarness });
	}
}
