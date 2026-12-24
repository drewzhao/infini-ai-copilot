// No external traffic without --live. Only generated prompts and synthetic tool
// results. Never log request/response data, hidden content, credentials or headers.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import host from "../provider.cjs";
import { simulatedHarness } from "../reports/index.mjs";
import { catalog } from "../mock-server/index.mjs";
import { readTurn, verifyHistory } from "../wire-verifier/index.mjs";
import { summarizeUsage } from "../../../out/usageMetrics.js";
import {
	baseTools,
	fixture,
	matchesToolChoice,
	models,
	prefixChanges,
	scenarios,
	steps,
	systemPrompt,
} from "./scenarios.mjs";

const originalFetch = globalThis.fetch;
const baseUrl = "http://127.0.0.1:1"; // intercepted in-process, no listener
const user = (text) => ({ role: 1, content: [new host.LanguageModelTextPart(text)] });

async function trial(model, scenario, run, live) {
	const workspace = await mkdtemp(join(tmpdir(), "genstudio-cache-"));
	const key = randomBytes(32),
		conversation = randomUUID();
	const transport = model.startsWith("glm-") ? "anthropic" : "openai";
	const protocol = transport === "anthropic" ? "messages" : "chat";
	const path = protocol === "chat" ? "/v1/chat/completions" : "/v1/messages";
	const instructions = systemPrompt();
	const history = [{ role: host.LanguageModelChatMessageRole.System, content: [new host.LanguageModelTextPart(instructions)] }];
	const ledger = [],
		rows = [],
		probes = new Map();
	const plan = steps(scenario, run, model);
	let session, previous, current, step, stream, usage;
	async function load() {
		session?.dispose();
		session = await host.openProvider({ workspace, key, baseUrl });
		session.provider.onDidConsumeUsage((event) => {
			usage = event;
		});
	}
	globalThis.fetch = async (url, init) => {
		if (String(url) === baseUrl + "/v1/models") {
			// The isolated gateway declares the protocol for the selected cache scenario.
			const list = catalog([model]);
			list.data[0].max_output_length = 2048;
			return Response.json(list);
		}
		if (String(url) !== baseUrl + path || init.method !== "POST") throw Error("route");
		const body = JSON.parse(init.body);
		if (body.model !== model || session === undefined) throw Error("model");
		if (protocol === "messages" && (body.system?.[0]?.text !== instructions || !body.system[0].cache_control)) {
			throw Error("missing system prefix");
		}
		current.replay = verifyHistory(body.messages, protocol, ledger);
		if (current.replay.turnErrors) throw Error("history");
		// Negative control is applied only to the outgoing wire copy.
		if (step.reverse) body.tools.reverse();
		if (step.omit) {
			if (!current.replay.expected) throw Error("no reasoning to omit");
			for (const m of body.messages)
				if (m.role === "assistant") {
					delete m.reasoning_content;
					if (Array.isArray(m.content))
						m.content = m.content.filter((b) => !["thinking", "redacted_thinking"].includes(b.type));
				}
			current.controlRemoved = current.replay.expected;
			delete current.replay;
		}
		current.prefix = prefixChanges(previous, body);
		if (!step.probe) previous = body;
		else probes.set(step.variant, body);
		let response;
		if (step.mockRejection) {
			current.source = "simulated-required-history-error";
			response = Response.json({ error: { message: "missing reasoning" } }, { status: 400 });
		} else if (live) {
			const headers = new Headers(init.headers);
			headers.set("Authorization", "Bearer " + process.env.GENSTUDIO_API_KEY);
			if (protocol === "messages") headers.set("x-api-key", process.env.GENSTUDIO_API_KEY);
			response = await originalFetch("https://cloud.infini-ai.com/maas" + path, {
				method: "POST",
				headers,
				redirect: "error",
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(120000),
			});
		} else
			response = new Response(fixture(model, ledger.length, step), {
				headers: { "Content-Type": "text/event-stream" },
			});
		current.status = response.status;
		if (response.ok)
			stream = response
				.clone()
				.text()
				.catch(() => "");
		return response;
	};
	try {
		await load();
		for (step of plan) {
			current = { model, transport, scenario, run, variant: step.variant, source: live ? "genstudio" : "fixture" };
			rows.push(current);
			if (step.reload) await load();
			stream = undefined;
			usage = undefined;
			if (!step.probe || probes.size === 0) {
				const prompt = step.call
					? "Check " + step.fixtureId + " now. Call lookup_case exactly once with case_id " + step.fixtureId + ". No text."
					: scenario === "reasoning" && !step.probe
						? "What is 197 times 432, modulo 97? Respond only with a number. No tools."
						: "Reply only OK. Do not call tools.";
				history.push(user(prompt));
			}
			const parts = [];
			const started = performance.now();
			try {
				await session.provider.provideLanguageModelChatResponse(
					session.models.find((m) => m.id === model),
					history,
					{ modelOptions: { _conversationId: conversation }, tools: step.tools ?? baseTools, toolMode: 1 },
					{ report: (p) => parts.push(p) },
					session.token
				);
				current.elapsedMs = Math.round(performance.now() - started);
				if (usage) {
					const { inputTokens, outputTokens, cachedTokens, cacheWriteTokens, ttftMs } = usage;
					Object.assign(current, { inputTokens, outputTokens, cachedTokens, cacheWriteTokens, ttftMs });
				}
				const turn = readTurn(await stream, protocol);
				const calls = parts.filter((p) => p instanceof host.LanguageModelToolCallPart);
				if (!matchesToolChoice(step, calls, turn.ids.length)) {
					current.callCount = calls.length;
					current.expectedCalls = step.call ? 1 : 0;
					current.error = "unexpected-tool-choice";
					break;
				}
				if (step.probe) continue;
				ledger.push(turn);
				history.push({ role: 2, content: parts });
				if (calls.length) {
					history.push({
						role: 1,
						content: [
							new host.LanguageModelToolResultPart(calls[0].callId, [
								new host.LanguageModelTextPart(
									JSON.stringify({ case_id: calls[0].input.case_id, status: rows.length % 2 ? "open" : "closed" })
								),
							]),
						],
					});
				}
			} catch {
				if (step.mockRejection && current.status === 400) current.expectedError = true;
				else {
					current.error = current.replay?.turnErrors
						? "history-mismatch"
						: current.status && current.status !== 200
							? "http"
							: "provider-or-stream";
					break;
				}
			}
		}
	} finally {
		session?.dispose();
		globalThis.fetch = originalFetch;
		await rm(workspace, { recursive: true, force: true });
	}
	const control = probes.get("control");
	for (const row of rows) {
		const variant = probes.get(row.variant);
		if (!variant || !control || row.variant === "control") continue;
		const delta = prefixChanges(control, variant);
		row.versusControl = delta;
		if (
			delta.systemChanged ||
			delta.parametersChanged ||
			delta.historyChanged !== (row.variant === "omitted") ||
			["added", "removed"].includes(row.variant) === delta.sameToolSet ||
			(row.variant === "reloaded" && delta.toolsChanged) ||
			(row.variant === "raw-reversed" && !delta.toolsChanged)
		)
			row.error = "confounded-control";
	}
	return rows;
}

function requested(value, allowed) {
	if (!value) return allowed;
	const selected = value.split(",");
	if (selected.some((x) => !allowed.includes(x))) throw Error("invalid option");
	return [...new Set(selected)];
}
async function main() {
	const { values } = parseArgs({
		options: {
			live: { type: "boolean" },
			model: { type: "string" },
			scenario: { type: "string" },
			runs: { type: "string" },
			help: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(
			"Default offline. --live requires GENSTUDIO_API_KEY and sends billable requests. --runs 1..10 (default 3) --model " +
				models.join(",") +
				" --scenario " +
				scenarios.join(",") +
				" (extra raw-order bypasses provider sorting)"
		);
		return;
	}
	const runs = Number(values.runs ?? 3);
	if (!Number.isInteger(runs) || runs < 1 || runs > 10 || (values.live && !process.env.GENSTUDIO_API_KEY))
		throw Error("invalid settings");
	const rows = [];
	for (const model of requested(values.model, models))
		for (const scenario of values.scenario ? requested(values.scenario, [...scenarios, "raw-order"]) : scenarios) {
			for (let run = 1; run <= runs; run++) {
				const result = await trial(model, scenario, run, !!values.live);
				rows.push(...result);
				if (values.live) console.error(model, scenario, run, result.length, result.find((r) => r.error)?.error ?? "ok");
			}
		}
	const groups = Object.groupBy(rows, (r) => [r.source, r.model, r.scenario, r.variant].join("/"));
	const summary = Object.fromEntries(
		Object.entries(groups).map(([k, list]) => [
			k,
			{ attempts: list.length, ...summarizeUsage(list.filter((r) => !r.error && r.inputTokens !== undefined)) },
		])
	);
	console.log(
		JSON.stringify(
			{
				fixtureVersion: 2,
				host: "simulated VS Code; restart reloads the provider",
				harness: simulatedHarness,
				runs,
				summary,
				rows,
			},
			null,
			2
		)
	);
	if (rows.some((r) => r.error)) process.exitCode = 1;
}

main().catch(() => {
	console.error("Benchmark failed. Check the build, selected scenarios, and credentials for live runs. See --help.");
	process.exitCode = 1;
});
