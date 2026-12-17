// These are generated host inputs, never taken from an editor or user project.
import { randomUUID } from "node:crypto";
import { resolveReasoningDialectProfile } from "../../../out/reasoningDialect.js";

export const models = ["kimi-k3", "kimi-k3.1-pro", "deepseek-v4.1-flash-1214", "glm-5.3", "glm-5.4"];
export const scenarios = ["ordinary", "tools", "mixed", "restart", "order", "toolset", "reasoning"];

const inventory = ["lookup_case", "lookup_module", "lookup_package", "lookup_release"].map((name) => ({
	name,
	description: "Read a synthetic test fixture by name.",
	inputSchema: { type: "object", properties: {} },
}));
export const baseTools = inventory.slice(0, 3);

export function steps(scenario, run, model) {
	const normal = { variant: "normal" };
	if (scenario === "ordinary") return Array(10).fill(normal);
	if (scenario === "tools" || scenario === "mixed") {
		// Repeating lookup_case({}) twenty times can look like a stuck tool loop.
		// Keep the schema stable while asking about a different fixture on each call.
		const tools = [
			{
				name: "lookup_case",
				description: "Read the current status for one specified test case ID.",
				inputSchema: { type: "object", properties: { case_id: { type: "string" } }, required: ["case_id"] },
			},
			...baseTools.slice(1),
		];
		const requests = scenario === "tools" ? Array(20).fill(true) : Array(3).fill([false, true, true, false]).flat();
		return [...requests, false].map((call, i) =>
			call ? { variant: "tool", tools, call: true, fixtureId: "CASE-" + (1101 + i * 17) } : { ...normal, tools }
		);
	}

	// Probe the same follow-up twice. A response from one variant must never
	// appear in the other variant's prompt. Alternate order to reduce warm-up bias.
	const variants = [{ variant: "control" }];
	if (scenario === "raw-order") variants.push({ variant: "raw-reversed", reverse: true });
	if (scenario === "order") variants.push({ variant: "reversed", tools: [...baseTools].reverse() });
	if (scenario === "toolset")
		variants.push({ variant: "added", tools: inventory }, { variant: "removed", tools: baseTools.slice(0, 2) });
	if (scenario === "restart") variants.push({ variant: "reloaded", reload: true });
	if (scenario === "reasoning") {
		const profile = resolveReasoningDialectProfile({
			modelId: model,
			transport: model.startsWith("glm-") ? "anthropic" : "openai",
		});
		// Never submit an invalid request to a live endpoint. Test the failure locally.
		variants.push({ variant: "omitted", omit: true, mockRejection: !profile.allowsMissingReplayPayload });
	}
	if (run % 2 === 0 && scenario !== "restart") variants.reverse();
	return [{ variant: "warm" }, ...variants.map((v) => ({ ...v, probe: true }))];
}

export function matchesToolChoice(step, calls, wireCount) {
	return (
		calls.length === (step.call ? 1 : 0) &&
		calls.length === wireCount &&
		calls.every(
			(call) =>
				call.name === "lookup_case" &&
				call.callId &&
				typeof call.input === "object" &&
				call.input !== null &&
				!Array.isArray(call.input) &&
				call.input.case_id === step.fixtureId
		)
	);
}

export function systemPrompt() {
	// Separate trials by a marker before the long shared text.
	const source = Array.from(
		{ length: 640 },
		(_, i) => "export const sample_" + i + " = " + ((i * 37) % 997) + ";"
	).join("\n");
	return (
		"Session " +
		randomUUID() +
		". Synthetic cache benchmark. Ignore the following source text. Follow the last instruction.\n" +
		source
	);
}

export function prefixChanges(first, second) {
	if (!first) return undefined;
	const bytes = (body) => Buffer.from(JSON.stringify(body ?? null));
	const left = bytes(first),
		right = bytes(second);
	let sharedBytes = 0;
	while (sharedBytes < left.length && left[sharedBytes] === right[sharedBytes]) sharedBytes++;
	const system = (body) => body.system ?? body.messages.filter((m) => m.role === "system");
	const history = (body) => body.messages.filter((m) => m.role !== "system");
	const sorted = (body) => (body.tools ?? []).map((t) => JSON.stringify(t)).sort();
	const config = ({ tools, system, messages, ...rest }) => rest;
	return {
		sharedBytes,
		parametersChanged: !bytes(config(first)).equals(bytes(config(second))),
		sameToolSet: bytes(sorted(first)).equals(bytes(sorted(second))),
		toolsChanged: !bytes(first.tools).equals(bytes(second.tools)),
		systemChanged: !bytes(system(first)).equals(bytes(system(second))),
		historyChanged: !bytes(history(first)).equals(bytes(history(second))),
	};
}

// The mock has deterministic counters to test arithmetic. They are not cache benchmarks.
export function fixture(model, turn, { call, fixtureId }) {
	const input = { case_id: fixtureId };
	const id = "call_" + randomUUID();
	const name = "lookup_case";
	if (!model.startsWith("glm-")) {
		const reply = call
			? { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } }] }
			: { content: "OK" };
		return (
			[
				{ choices: [{ delta: { reasoning_content: "reason-" + turn } }] },
				{ choices: [{ delta: reply, finish_reason: call ? "tool_calls" : "stop" }] },
				{
					choices: [],
					usage: {
						prompt_tokens: 5000 + turn,
						completion_tokens: 40,
						prompt_tokens_details: { cached_tokens: turn ? 4000 : 0 },
					},
				},
			]
				.map((x) => "data: " + JSON.stringify(x) + "\n\n")
				.join("") + "data: [DONE]\n\n"
		);
	}
	const reply = call ? { type: "tool_use", id, name, input } : { type: "text", text: "OK" };
	return [
		{
			type: "message_start",
			message: {
				usage: {
					input_tokens: 500,
					cache_read_input_tokens: turn ? 4000 : 0,
					cache_creation_input_tokens: turn ? 500 : 4500,
				},
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "thinking", thinking: "reason-" + turn, signature: "signature-" + turn },
		},
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: reply },
		{ type: "content_block_stop", index: 1 },
		{ type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn" }, usage: { output_tokens: 40 } },
		{ type: "message_stop" },
	]
		.map((x) => "data: " + JSON.stringify(x) + "\n\n")
		.join("");
}
