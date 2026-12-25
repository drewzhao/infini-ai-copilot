// Native Gemini acceptance. No real network without an explicit --live and exact model ID.
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { affinityVerifier } from "./mock-server/index.mjs";
import { simulatedHarness } from "./reports/index.mjs";
import { geminiLedger, Failure, signatureRetry } from "./gemini-wire.mjs";

const catalog = "https://cloud.infini-ai.com/maas/v1/models";
const endpoint = (id) => "https://cloud.infini-ai.com/maas/v1beta/models/" + id + ":streamGenerateContent?alt=sse";
const marker = () => randomBytes(5).toString("hex").toUpperCase();

function scenario(first, north, south) {
	const prefix = Array.from({ length: 360 }, (_, i) => "Sample " + i + " is a non-executable line of test data.").join(
		"\n"
	);
	return [
		[
			{
				name: "ordinary",
				prompt: "Session " + marker() + "\n" + prefix + "\nIgnore these sample lines. No tools. Reply only OK.",
				expected: "OK",
			},
			{
				name: "single",
				prompt: "Call read_north with record 1. Reply with its exact marker only, no formatting.",
				calls: [{ name: "read_north", args: { record: 1 } }],
			},
			{ name: "single-result", results: { 1: first }, expected: first },
			{
				name: "parallel",
				prompt:
					"Call BOTH functions in parallel in ONE turn: read_north with record 2 and read_south with record 3. Do not wait for one before calling the other. Once both return, reply with the two exact markers in north then south order, separated by one space. No formatting.",
				calls: [
					{ name: "read_north", args: { record: 2 } },
					{ name: "read_south", args: { record: 3 } },
				],
			},
		],
		[{ name: "parallel-result", results: { 2: north, 3: south }, expected: north + " " + south }],
		[
			{
				name: "resume",
				prompt:
					"You already received the two required markers in your previous answer. Reverse the order of the two space-separated strings in your last answer. Reply only with the reversed pair. No tools or other text.",
				expected: south + " " + north,
			},
		],
	];
}

function fixture(step, turn, simulateRejection) {
	const signature = Buffer.from("signed-" + turn).toString("base64");
	const parts = step.calls
		? step.calls.map((call, i) => ({
				functionCall: { ...call, id: "native-" + call.args.record },
				...(i ? {} : { thoughtSignature: signature }),
			}))
		: [{ text: step.expected, thoughtSignature: signature }];
	if (simulateRejection && !step.calls) {
		parts[0] = { text: step.expected };
		parts.push({ text: "", thoughtSignature: signature });
	}
	parts.unshift({ thought: true, text: "Display only" });
	const usageMetadata = {
		promptTokenCount: 5000 + turn,
		candidatesTokenCount: 12,
		thoughtsTokenCount: 5,
		toolUsePromptTokenCount: 3,
		cachedContentTokenCount: turn === 1 ? 0 : 4800,
	};
	return parts
		.map((part, i) => {
			const last = i === parts.length - 1;
			return (
				"data: " +
				JSON.stringify({
					candidates: [{ content: { role: "model", parts: [part] }, ...(last ? { finishReason: "STOP" } : {}) }],
					...(last ? { usageMetadata } : {}),
				}) +
				"\n\n"
			);
		})
		.join("");
}

// Keep only numeric status and strictly formatted trace IDs. API error bodies
// may contain request text or credentials, so never print or persist them.
export function httpEvidence(response) {
	const evidence = { status: response.status };
	for (const header of ["traceresponse", "traceparent", "x-trace-id", "x-request-id"]) {
		const value = response.headers.get(header);
		if (value && /^(?:00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}|[0-9a-f]{32})$/i.test(value)) {
			evidence.trace = value;
			break;
		}
	}
	return evidence;
}

async function forward(url, raw, sessionId) {
	return fetch(url, {
		method: raw ? "POST" : "GET",
		redirect: "error",
		signal: AbortSignal.timeout(90000),
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer " + process.env.GENSTUDIO_API_KEY,
			...(sessionId ? { "session-id": sessionId } : {}),
		},
		body: raw,
	});
}

async function readReply(response, evidence, allowSignatureRetry = false) {
	Object.assign(evidence, httpEvidence(response));
	if (allowSignatureRetry && response.status === 400) {
		// Return only the validation location to the provider. Never relay
		// upstream free text or persist any of the rejected body.
		const location = (await response.text()).match(
			/contents\[(\d+)\]\.parts\[(\d+)\]\.data: required oneof field/
		)?.[0];
		if (location) return { location };
		throw new Failure("HTTP 400");
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new Failure("HTTP " + response.status);
	}
	return { text: await response.text() };
}

function worker(input, dispatch) {
	return new Promise((resolve, reject) => {
		const child = fork(new URL("./gemini-worker.cjs", import.meta.url), [], {
			env: {},
			execArgv: [],
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			timeout: 100000 * (input.steps.length + 1),
		});
		let output;
		child.once("error", () => reject(new Failure("worker launch")));
		child.once("exit", (code) =>
			code === 0 && output?.history ? resolve(output) : reject(new Failure(output?.error ?? "worker"))
		);
		child.on("message", async (msg) => {
			if (!msg.request) {
				output = msg;
				return;
			}
			try {
				child.send(await dispatch(msg));
			} catch (e) {
				reject(e);
				child.kill();
			}
		});
		child.send(input);
	});
}

export async function runGemini({ live = false, hostThinking, model, simulateRejection = false } = {}) {
	if (live && (simulateRejection || hostThinking)) throw new Failure("Offline fixture only");
	const id = live ? model : "gemini-example";
	if (!id || !/^gemini-[a-z0-9][a-z0-9.-]{0,100}$/.test(id) || id.includes(".."))
		throw new Failure("Pass an exact Gemini --model ID.");
	if (live && !process.env.GENSTUDIO_API_KEY) throw new Failure("Set GENSTUDIO_API_KEY before --live.");
	const { summarizeUsage } = await import("../../out/usageMetrics.js");
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-gemini-"));
	const common = {
		workspace,
		id,
		live,
		hostThinking,
		apiKey: randomUUID(),
		key: randomBytes(32).toString("base64"),
		session: randomUUID(),
	};
	const first = marker(),
		north = marker(),
		south = marker();
	const batches = scenario(first, north, south),
		steps = batches.flat();
	const ledger = geminiLedger(),
		affinity = affinityVerifier();
	const result = {
		id,
		protocol: "gemini",
		harness: simulatedHarness,
		mode: live ? "live" : "mock",
		complete: false,
		completedRestarts: 0,
		discoveries: 0,
		checks: [],
		...(live || simulateRejection ? { requests: [] } : {}),
	};
	let active, retry;
	const request = (step) => {
		active = { step };
		result.requests?.push(active);
		return active;
	};
	async function dispatch({ url, method, sessionId, raw }) {
		if (!retry && method === "GET" && url === catalog && !raw && result.discoveries < batches.length) {
			const row = live
				? JSON.parse((await readReply(await forward(catalog), request("discovery"))).text).data.find((m) => m.id === id)
				: { id, object: "model", model_type: "大语言模型", context_length: 131072, max_output_length: 8192 };
			if (!row) throw new Failure("model discovery");
			result.discoveries++;
			return { type: "application/json", text: JSON.stringify({ object: "list", data: [row] }) };
		}
		const step = steps[result.checks.length];
		active = { step: step?.name ?? "unexpected" };
		if (!step || method !== "POST" || url !== endpoint(id) || typeof raw !== "string")
			throw new Failure("unexpected route");
		if (!affinity(sessionId, undefined, false)) throw new Failure("session affinity");
		const check = retry ? retry(raw) : ledger.check(JSON.parse(raw), step);
		const attempt = request(step.name);
		attempt.sentSignatures = check.signatures;
		if (retry) attempt.omittedSignatures = check.omittedSignatures;
		let response;
		if (live) response = await forward(endpoint(id), raw, sessionId);
		else if (simulateRejection && step.name === "parallel-result" && !retry)
			response = new Response("private detail contents[1].parts[1].data: required oneof field data is not set", {
				status: 400,
				headers: { traceresponse: "1".repeat(32) },
			});
		else
			response = new Response(fixture(step, result.checks.length + 1, simulateRejection), {
				headers: retry ? { traceresponse: "2".repeat(32) } : {},
			});
		const { text, location } = await readReply(response, attempt, !retry);
		if (location) {
			retry = (nextRaw) => signatureRetry(raw, location, check)(nextRaw);
			return { status: 400, type: "application/json", text: JSON.stringify({ error: { message: location } }) };
		}
		retry = undefined;
		result.checks.push({ ...check, ...ledger.record(text, step, attempt) });
		return { type: "text/event-stream", text };
	}
	try {
		for (const [file, value] of Object.entries({ first, north, south }))
			await writeFile(join(workspace, file + ".txt"), value, { mode: 0o600 });
		let history = [];
		const usage = [];
		for (const [i, batch] of batches.entries()) {
			active = { step: "discovery" };
			const replies = await worker(
				{ ...common, servingWindow: i % 2 ? "B" : "A", history, steps: batch.map(({ prompt }) => ({ prompt })) },
				dispatch
			);
			result.completedRestarts = i;
			history = replies.history;
			usage.push(...replies.usage);
		}
		active = { step: "verification" };
		if (
			result.discoveries !== batches.length ||
			result.checks.length !== steps.length ||
			history.length !== steps.length * 2
		)
			throw new Failure("turn count");
		for (const [i, check] of result.checks.entries()) {
			const assistant = history[2 * i + 1].parts;
			const reply = assistant
				.filter((p) => p.kind === "text")
				.map((p) => p.value)
				.join("")
				.trim();
			if (steps[i].expected && reply !== steps[i].expected) check.answer = false;
			if (assistant.filter((p) => p.kind === "call").length !== check.calls) throw new Failure("visible calls");
		}
		result.usage = summarizeUsage(usage);
		result.repeatedPrefix = summarizeUsage(usage.slice(1));
		if (
			usage.length !== steps.length ||
			usage.some(
				(u, i) =>
					u.transport !== "vertex" ||
					u.inputTokens !== result.checks[i].promptTokens ||
					u.outputTokens !== result.checks[i].outputTokens ||
					u.cachedTokens !== result.checks[i].cachedTokens
			)
		)
			throw new Failure("usage counters");
		const wrongAnswer = result.checks.find((c) => !c.answer);
		if (wrongAnswer) {
			active = { step: wrongAnswer.step };
			throw new Failure("marker answer");
		}
		if (!result.checks.at(-1).tool) throw new Failure("no tool signature sample");
		result.complete = true;
	} catch (e) {
		result.failedStep = active?.step;
		result.error =
			retry && e.message === "provider" ? "HTTP 400" : e instanceof Failure ? e.message : "provider or network";
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
	return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({
		options: {
			"dry-run": { type: "boolean" },
			live: { type: "boolean" },
			mock: { type: "boolean" },
			model: { type: "string" },
			report: { type: "string" },
		},
	});
	if (values["dry-run"] || (!values.live && !values.mock)) {
		console.log(
			"Dry run. --live --model ID sends 3 GET /maas/v1/models and 6 billable POST /maas/v1beta/models/ID:streamGenerateContent?alt=sse to cloud.infini-ai.com, with up to one extra POST per turn for a rejected empty signature, including a long prefix and two provider restarts. --mock runs offline."
		);
	} else {
		try {
			if (values.live && values.mock) throw new Failure("Choose one of --live or --mock.");
			const result = await runGemini(values);
			const json = JSON.stringify(result, null, 2) + "\n";
			if (values.report) await writeFile(values.report, json, { flag: "wx", mode: 0o600 });
			process.stdout.write(json);
			if (!result.complete) process.exitCode = 1;
		} catch (e) {
			console.error(e instanceof Failure ? e.message : "Unable to run test or write report to a new path.");
			process.exitCode = 1;
		}
	}
}
