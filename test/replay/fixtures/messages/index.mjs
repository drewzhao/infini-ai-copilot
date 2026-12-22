export function messagesFixture({ turn, tool, empty, answer, usage }) {
	const events = [{ type: "message_start", message: { type: "message", role: "assistant", content: [], usage } }];
	let index = 0;
	function add(content_block, ...deltas) {
		events.push({ type: "content_block_start", index, content_block });
		for (const delta of deltas) events.push({ type: "content_block_delta", index, delta });
		events.push({ type: "content_block_stop", index });
		index++;
	}
	if (!empty) {
		add(
			{ type: "thinking", thinking: "" },
			{ type: "thinking_delta", thinking: "synthetic " + turn + " 推理 " },
			{ type: "signature_delta", signature: "signature-" },
			{ type: "signature_delta", signature: String(turn) }
		);
		add({ type: "redacted_thinking", data: "redacted-" + turn });
	}
	if (tool)
		add(
			{ type: "tool_use", id: "call_abcdefghijklmno_" + turn, name: "read_marker", input: {} },
			{ type: "input_json_delta", partial_json: JSON.stringify({ record: 281 }) }
		);
	else add({ type: "text", text: "" }, { type: "text_delta", text: answer });
	events.push(
		{ type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" } },
		{ type: "message_stop" }
	);
	return events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
}
