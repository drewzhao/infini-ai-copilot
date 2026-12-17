// Independent of the production parser, store, and replay diagnostics. The ledger
// keeps only order, type, and digests. Never export payloads or hashes to reports.
import { createHash } from "node:crypto";
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function requireWire(ok) {
	if (!ok) throw Error("Invalid or incomplete protocol stream");
}
const arr = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === "string" ? value : "");

function argsDigest(name, input) {
	if (typeof input === "string") {
		try {
			input = input ? JSON.parse(input) : {};
		} catch {
			throw Error("Invalid tool argument JSON");
		}
	}
	const ordered = (v) =>
		Array.isArray(v)
			? v.map(ordered)
			: v && typeof v === "object"
				? Object.fromEntries(
						Object.keys(v)
							.sort()
							.map((k) => [k, ordered(v[k])])
					)
				: v;
	return hash([name, ordered(input ?? {})]);
}
function describeChat(reasoning, details, calls) {
	const parts = [];
	if (reasoning) parts.push(hash(["reasoning_content", reasoning]));
	if (details?.length) parts.push(hash(["reasoning_details", details]));
	return {
		parts,
		ids: calls.map((c) => hash(c.id)),
		calls: calls.map((c) => argsDigest(c.function?.name, c.function?.arguments)),
		signatures: 0,
	};
}

function describeMessages(blocks) {
	const parts = [],
		ids = [],
		calls = [];
	let signatures = 0,
		offset = 0;
	for (const b of blocks) {
		switch (b.type) {
			case "text":
				offset += text(b.text).length;
				break;
			case "tool_use":
				ids.push(hash(b.id));
				calls.push(argsDigest(b.name, b.fragments || b.input));
				break;
			case "thinking":
				if (b.signature) signatures++;
				if (b.signature || b.thinking) parts.push(hash([offset, ids.length, b.type, b.thinking, b.signature]));
				break;
			case "redacted_thinking":
				parts.push(hash([offset, ids.length, b.type, b.data]));
				break;
		}
	}
	return { parts, ids, calls, signatures };
}

function events(sse) {
	const data = sse
		.replaceAll("\r\n", "\n")
		.split(/\n\n+/)
		.map((frame) =>
			frame
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n")
				.trim()
		)
		.filter(Boolean);
	requireWire(data.length);
	return data.map((line) => {
		if (line === "[DONE]") return line;
		try {
			return JSON.parse(line);
		} catch {
			throw Error("Invalid JSON in stream");
		}
	});
}

export function readTurn(sse, protocol) {
	const frames = events(sse);
	requireWire(frames.every((f) => f && !f.error && f.type !== "error"));
	if (protocol === "chat") {
		let joined = "",
			finish;
		const calls = [],
			details = [];
		for (const frame of frames) {
			const choice = frame.choices?.[0];
			if (!choice) continue;
			finish = choice.finish_reason || finish;
			const d = choice.delta ?? {};
			joined += text(d.reasoning_content ?? d.thinking ?? choice.reasoning_content ?? choice.thinking);
			details.push(...arr(d.reasoning_details));
			for (const call of arr(d.tool_calls)) {
				const c = (calls[call.index ?? 0] ??= { function: { name: "", arguments: "" } });
				if (call.id) c.id = call.id;
				if (call.function?.name) c.function.name = call.function.name;
				c.function.arguments += text(call.function?.arguments);
			}
		}
		requireWire(finish ? ["stop", "tool_calls"].includes(finish) : frames.at(-1) === "[DONE]");
		return describeChat(joined, details, calls);
	}
	requireWire(protocol === "messages");
	const blocks = [],
		open = new Set();
	let ended = false;
	for (const f of frames) {
		if (f === "[DONE]" || f.type === "ping") continue;
		requireWire(!ended);
		const i = f.index;
		if (f.type === "content_block_start") {
			requireWire(i === blocks.length && f.content_block?.type);
			blocks.push({ ...f.content_block });
			open.add(i);
		} else if (f.type === "content_block_delta") {
			requireWire(open.has(i));
			if (f.delta?.type === "input_json_delta")
				blocks[i].fragments = (blocks[i].fragments ?? "") + f.delta.partial_json;
			const field = { thinking_delta: "thinking", signature_delta: "signature", text_delta: "text" }[f.delta?.type];
			if (field) blocks[i][field] = (blocks[i][field] ?? "") + f.delta[field];
		} else if (f.type === "content_block_stop") requireWire(open.delete(i));
		else if (f.type === "message_stop") ended = true;
	}
	requireWire(ended && !open.size && blocks.length);
	return describeMessages(blocks);
}

export function verifyHistory(messages, protocol, ledger) {
	const actual = [],
		results = [];
	for (const m of messages) {
		if (m.role === "assistant") {
			actual.push(
				protocol === "chat"
					? describeChat(m.reasoning_content, m.reasoning_details, arr(m.tool_calls))
					: describeMessages(arr(m.content))
			);
		} else {
			if (
				m.reasoning_content ||
				m.reasoning_details?.length ||
				arr(m.content).some((b) => ["thinking", "redacted_thinking"].includes(b.type))
			)
				throw Error("Reasoning injected into non-assistant message");
			if (m.role === "tool") results.push(hash(m.tool_call_id));
			for (const b of arr(m.content)) if (b.type === "tool_result") results.push(hash(b.tool_use_id));
		}
	}
	const counts = {
		ordinary: 0,
		tool: 0,
		signatures: 0,
		empty: 0,
		expected: 0,
		matched: 0,
		unexpected: 0,
		turnErrors: 0,
	};
	for (let i = 0; i < Math.max(ledger.length, actual.length); i++) {
		const entry = ledger[i],
			out = actual[i];
		counts.expected += entry?.parts.length ?? 0;
		if (entry) {
			if (!entry.parts.length) counts.empty++;
			else counts[entry.ids.length ? "tool" : "ordinary"] += entry.parts.length;
			counts.signatures += entry.signatures;
		}
		if (!entry || !out || hash(entry) !== hash(out)) {
			counts.turnErrors++;
			counts.unexpected += out?.parts.length ?? 0;
		} else counts.matched += entry.parts.length;
	}
	if (hash(results.sort()) !== hash(ledger.flatMap((turn) => turn.ids).sort())) counts.turnErrors++;
	return counts;
}

export function visibleReply(sse, protocol) {
	return events(sse)
		.map((f) =>
			protocol === "chat" ? text(f.choices?.[0]?.delta?.content) : text(f.delta?.text ?? f.content_block?.text)
		)
		.join("");
}
