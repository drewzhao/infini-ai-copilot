import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { testServer, protocolFor } from "../mock-server/index.mjs";

function worker(input) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [fileURLToPath(new URL("../worker.cjs", import.meta.url))], {
			env: {},
			timeout: 480000,
			stdio: "pipe",
		});
		let stdout = "",
			stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.once("error", () => reject(Error("Worker launch failed")));
		child.on("close", (code) => {
			if (code === 0) {
				try {
					return resolve(JSON.parse(stdout));
				} catch {
					reject(Error("Invalid worker output"));
					return;
				}
			}
			const failures = new Map([
				["tool", "Expected a single marker tool call"],
				["answer", "Missing marker or reply"],
				["thinking", "Unexpected thinking UI output"],
				["tool-fragment", "Tool argument fragment without active tool"],
				["ProviderProtocolError", "Unexpected provider stream event"],
				["StreamParseError", "Stream could not be parsed"],
				["HttpError", "Provider HTTP error"],
				["NetworkError", "Network error"],
				["RequestTimeoutError", "Request timed out"],
				["preflight", "Replay preflight rejected history"],
				["discovery", "Model discovery timed out"],
			]);
			reject(Error(failures.get(stderr) ?? (code === null ? "Worker interrupted" : "Provider failed")));
		});
		child.stdin.on("error", () => reject(Error("Worker pipe closed")));
		child.stdin.end(JSON.stringify(input));
	});
}

function episodes(restarts) {
	const marker = randomBytes(5).toString("hex");
	const session = randomUUID();
	const rounds = [
		[
			{ name: "ordinary", prompt: "What is 37 times 19 minus 22? Answer with just the integer.", answer: "681" },
			{
				name: "call",
				tool: true,
				prompt:
					"Calculate the remainder when (73 * 119 + 86 * 31 - 105) is divided by 997. Use this integer as the record argument to call read_marker exactly once. After receiving the tool result, reply only with the exact marker.",
			},
			{ name: "result", result: marker, answer: marker, check: marker },
		],
	];
	for (let i = 0; i < restarts; i++)
		rounds.push([
			{
				name: "resume",
				prompt: "What exact marker did read_marker return? Reply with only the marker.",
				answer: marker,
				check: marker,
			},
		]);
	rounds.at(-1).push({ name: "new", prompt: "What is 6 plus 8?", answer: "14", reset: true });
	return rounds.map((steps) => steps.map((s) => ({ ...s, session: s.reset ? randomUUID() : session })));
}

export async function runSession({ id, live = false, hostThinking, restarts = 3 }) {
	if (live && hostThinking) throw Error("Offline fixture only");
	const batches = episodes(restarts);
	const server = await testServer({ id, live, steps: batches.flat() });
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-replay-"));
	const key = randomBytes(32).toString("base64");
	const result = {
		id,
		protocol: protocolFor(id),
		requestedRestarts: restarts,
		completedRestarts: 0,
		checks: server.checks,
	};
	let history = [];
	try {
		for (const [i, steps] of batches.entries()) {
			history = await worker({
				baseUrl: server.baseUrl,
				workspace,
				servingWindow: i % 2 ? "B" : "A",
				apiKey: server.apiKey,
				key,
				id,
				history,
				hostThinking,
				steps,
			});
			result.completedRestarts = i;
		}
		if (server.checks.length !== batches.flat().length) throw Error("Unexpected request count");
		const resumed = server.checks.filter((s) => s.step === "resume");
		result.complete = resumed.length === restarts && resumed.every((s) => s.expected === s.matched && !s.turnErrors);
	} catch (e) {
		result.complete = false;
		result.error = server.error ?? e.message;
	} finally {
		server.close();
		await rm(workspace, { recursive: true, force: true });
	}
	return result;
}
