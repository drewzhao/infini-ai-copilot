export function chatFixture({ turn, tool, empty, answer }) {
	const data = (delta) => "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] });
	const message = tool
		? {
				tool_calls: [
					{
						id: "call_abcdefghijklmno_" + turn,
						index: 0,
						type: "function",
						function: { name: "read_marker", arguments: JSON.stringify({ record: 281 }) },
					},
				],
			}
		: { content: answer };
	return [
		...(empty ? [] : [data({ reasoning_content: "synthetic " + turn }), data({ reasoning_content: " 推理 " })]),
		data(message),
		"data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] }),
		"data: [DONE]",
		"",
	].join("\n\n");
}
