import assert from "assert/strict";
import { StreamDiagnostics } from "./streamDiagnostics";

const secret = "never-copy-this";
const call = { functionCall: { name: secret, args: { path: secret } } };
const chunk = (...parts: unknown[]) => JSON.stringify({ candidates: [{ content: { parts } }] });

describe("Incoming SSE diagnostics", () => {
	it("locates the first Gemini call independently of a later unsigned parallel call", () => {
		const stream = new StreamDiagnostics("vertex");
		const first = chunk({ text: "想", thought: true }, { text: "ok" });
		stream.observe(first);
		const second = chunk({ ...call, thoughtSignature: secret }, call);
		stream.observe(second);
		const before = stream.snapshot();
		assert.equal(before.events, 2);
		assert.equal(before.bytes, Buffer.byteLength(first + second));
		assert.equal(before.calls, 2);
		assert.equal(before.thinking, true);
		assert.equal(before.thoughtBytes, 3);
		assert.equal(before.textBytes, 2);
		assert.deepEqual(before.firstCall, { event: 1, part: 0 });
		assert.equal(before.firstCallSignature, "present");
		assert.equal(before.signatureElsewhere, false);
		assert.deepEqual(before.parts[3], { event: 1, part: 1, type: "functionCall", signature: "absent" });
		assert.equal(before.terminal, undefined);

		stream.observe(
			JSON.stringify({ usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 88, candidatesTokenCount: 1 } })
		);
		stream.observe(
			JSON.stringify({
				candidates: [{ finishReason: "MAX_TOKENS" }],
				usageMetadata: { toolUsePromptTokenCount: 5, candidatesTokenCount: 9, thoughtsTokenCount: 2 },
			})
		);
		stream.observe("[DONE]");
		const after = stream.snapshot();
		assert.equal(after.finishReason, "MAX_TOKENS");
		assert.equal(after.terminal, "MAX_TOKENS");
		assert.deepEqual(after.usage, { inputTokens: 105, outputTokens: 11, cachedTokens: 88, reasoningTokens: 2 });
		assert.equal(before.events, 2);
		before.parts[0].part = 100;
		assert.equal(stream.snapshot().parts[0].part, 0);
		assert.doesNotMatch(JSON.stringify(stream), /never-copy/);
	});

	it("distinguishes missing, empty and wrong-type signatures from a valid signature on a sibling", () => {
		for (const thoughtSignature of [undefined, "", "  ", null, [], {}, 1]) {
			const stream = new StreamDiagnostics("vertex");
			stream.observe(chunk({ ...call, thoughtSignature }));
			assert.equal(stream.snapshot().firstCallSignature, thoughtSignature === undefined ? "absent" : "invalid");
			assert.equal(stream.snapshot().signature, false);
			for (const part of [
				{ text: "", thoughtSignature: secret },
				{ thoughtSignature: secret },
				{ ...call, thoughtSignature: secret },
			]) {
				stream.observe(chunk(part));
			}
			const s = stream.snapshot();
			assert.equal(s.signatureElsewhere, true);
			assert.deepEqual(s.firstOtherSignature, { event: 1, part: 0 });
			assert.equal(s.firstOtherSignatureType, "emptyText");
			assert.deepEqual(
				s.parts.map((p) => p.type),
				["functionCall", "emptyText", "signature", "functionCall"]
			);
		}
	});

	it("finds early and late signatures even outside the bounded Gemini part list", () => {
		for (const before of [false, true]) {
			const stream = new StreamDiagnostics("vertex");
			for (let i = 0; i < 1000; i++) stream.observe(chunk({ text: secret }));
			const signature = { text: "hi", thoughtSignature: secret };
			stream.observe(before ? chunk(signature, call) : chunk(call, signature));
			const s = stream.snapshot();
			assert.equal(s.truncated, true);
			assert.equal(s.parts.length, 32);
			assert.equal(s.firstCallSignature, "absent");
			assert.equal(s.signatureElsewhere, true);
			assert.deepEqual(s.firstCall, { event: 1000, part: before ? 1 : 0 });
			assert.deepEqual(s.firstOtherSignature, { event: 1000, part: before ? 0 : 1 });
			assert.equal(s.firstOtherSignatureType, "text");
			assert.ok(JSON.stringify(s).length < 4096);
		}
	});

	it("counts Chat tool calls once across argument fragments and distinguishes missing usage from zero", () => {
		const stream = new StreamDiagnostics("openai");
		const chat = (delta: unknown, finish_reason?: string) =>
			stream.observe(JSON.stringify({ choices: [{ delta, finish_reason }] }));
		chat({ content: "hey", reasoning_content: "🤔", tool_calls: [{ index: 0, id: "  " }] });
		assert.equal(stream.snapshot().hasToolCallId, false);
		chat({
			reasoning_details: [{ type: "reasoning.encrypted", data: secret }],
			tool_calls: [{ index: 0, id: secret }, { index: 1 }],
		});
		chat({ tool_calls: [{ index: 1, function: { arguments: secret } }] }, "tool_calls");
		assert.equal(stream.snapshot().usage, undefined);
		stream.observe(
			JSON.stringify({
				choices: [],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 11 },
				},
			})
		);
		stream.observe(" [DONE] ");
		const s = stream.snapshot();
		assert.equal(s.reasoningDetails && s.reasoningContent && s.encryptedContent, true);
		assert.equal(s.calls, 2);
		assert.equal(s.hasToolCallId, true);
		assert.equal(s.textBytes, 3);
		assert.equal(s.thoughtBytes, 4);
		assert.equal(s.finishReason, "tool_calls");
		assert.equal(s.done, true);
		assert.deepEqual(s.usage, { inputTokens: 10, outputTokens: 5, cachedTokens: 0 });
		assert.doesNotMatch(JSON.stringify(stream), /never-copy/);
	});

	it("keeps Chat cache TTL and reasoning counters across split usage events without retaining raw data", () => {
		const stream = new StreamDiagnostics("openai");
		const feed = (usage: unknown) => stream.observe(JSON.stringify({ choices: [], usage }));
		feed({
			prompt_tokens: 140,
			prompt_tokens_details: { cached_tokens: 0, cache_creation_input_tokens: 40, cache_type: secret },
		});
		const partial = stream.snapshot();
		assert.deepEqual(partial.usage, { inputTokens: 140, cachedTokens: 0, cacheWriteTokens: 40 });
		feed({
			prompt_tokens_details: {
				cache_write_tokens: 40,
				cache_creation: { ephemeral_1h_input_tokens: 40, other: secret },
			},
		});
		feed({ completion_tokens: 11, completion_tokens_details: { reasoning_tokens: 8, raw: secret } });
		feed({
			prompt_tokens_details: { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: "40" } },
		});
		assert.deepEqual(stream.snapshot().usage, {
			...partial.usage,
			outputTokens: 11,
			cacheWrite5mTokens: 0,
			cacheWrite1hTokens: 40,
			reasoningTokens: 8,
		});
		assert.doesNotMatch(JSON.stringify(stream), /never-copy/);
	});
	it("keeps reported reasoning within the output total across sparse Messages and Responses events", () => {
		for (const protocol of ["anthropic", "responses"] as const) {
			const stream = new StreamDiagnostics(protocol);
			const feed = (usage: unknown) =>
				stream.observe(
					JSON.stringify(protocol === "anthropic" ? { usage } : { response: { usage } }),
					protocol === "anthropic" ? "message_delta" : "response.completed"
				);
			const key = protocol === "anthropic" ? "thinking_tokens" : "reasoning_tokens";
			feed({ output_tokens_details: { [key]: 7, raw: secret } });
			assert.equal(stream.snapshot().usage, undefined);
			feed({ output_tokens: 6 });
			assert.deepEqual(stream.snapshot().usage, { outputTokens: 6 });
			feed({ output_tokens: 13 });
			assert.deepEqual(stream.snapshot().usage, { outputTokens: 13, reasoningTokens: 7 });
			feed({ output_tokens_details: { [key]: 0 } });
			assert.deepEqual(stream.snapshot().usage, { outputTokens: 13, reasoningTokens: 0 });
			assert.doesNotMatch(JSON.stringify(stream), /never-copy/);
		}
	});
	it("uses native Messages counts when a gateway also supplies aggregate prompt tokens", () => {
		const stream = new StreamDiagnostics("anthropic");
		const usage = {
			prompt_tokens: 120,
			input_tokens: 10,
			cache_read_input_tokens: 100,
			cache_creation_input_tokens: 10,
		};
		stream.observe(
			JSON.stringify({ message: { usage: { prompt_tokens: 120, cache_read_input_tokens: 100 } } }),
			"message_start"
		);
		assert.deepEqual(stream.snapshot().usage, { inputTokens: 120, cachedTokens: 100 });
		stream.observe(JSON.stringify({ usage: { ...usage, output_tokens: 8 } }), "message_delta");
		stream.observe(JSON.stringify({ usage: { prompt_tokens: 120 } }), "message_delta");
		assert.deepEqual(stream.snapshot().usage, {
			inputTokens: 120,
			cachedTokens: 100,
			cacheWriteTokens: 10,
			outputTokens: 8,
		});
	});

	it("keeps separate Messages write counts across sparse events without double counting or inventing zeros", () => {
		const stream = new StreamDiagnostics("anthropic");
		const start = {
			input_tokens: 7,
			cache_read_input_tokens: 50,
			cache_creation_input_tokens: 30,
			cache_creation: { ephemeral_1h_input_tokens: 30, ephemeral_5m_input_tokens: -1, other: secret },
		};
		stream.observe(JSON.stringify({ message: { usage: start } }), "message_start");
		assert.deepEqual(stream.snapshot().usage, {
			inputTokens: 87,
			cachedTokens: 50,
			cacheWriteTokens: 30,
			cacheWrite1hTokens: 30,
		});
		const delta = { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: "30" } };
		stream.observe(JSON.stringify({ usage: delta }), "message_delta");
		stream.observe(JSON.stringify({ usage: { output_tokens: 4 } }), "message_delta");
		assert.deepEqual(stream.snapshot().usage, {
			inputTokens: 87,
			outputTokens: 4,
			cachedTokens: 50,
			cacheWriteTokens: 30,
			cacheWrite5mTokens: 0,
			cacheWrite1hTokens: 30,
		});
		assert.doesNotMatch(JSON.stringify(stream), /never-copy/);
	});

	it("retains Messages partial usage on failure and tracks stop separately from stop_reason", () => {
		const stream = new StreamDiagnostics("anthropic");
		const at = (type: string, value: object) => stream.observe(JSON.stringify(value), type);
		at("message_start", {
			message: { usage: { input_tokens: 5, cache_read_input_tokens: 8, cache_creation_input_tokens: 4 } },
		});
		at("content_block_delta", { delta: { type: "thinking_delta", thinking: "ok" } });
		at("content_block_delta", { delta: { type: "signature_delta", signature: secret } });
		at("content_block_start", { index: 1, content_block: { type: "tool_use", name: secret, id: secret } });
		at("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: secret } });
		const partial = stream.snapshot();
		assert.deepEqual(partial.usage, { inputTokens: 17, cachedTokens: 8, cacheWriteTokens: 4 });
		assert.equal(partial.calls, 1);
		assert.equal(partial.hasToolCallId, true);
		assert.equal(partial.thoughtBytes, 2);
		assert.equal(partial.thinking && partial.signature, true);
		at("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } });
		assert.equal(stream.snapshot().terminal, undefined);
		at("message_stop", {});
		const end = stream.snapshot();
		assert.equal(end.terminal, "message_stop");
		assert.equal(end.finishReason, "tool_use");
		assert.deepEqual(end.usage, { ...partial.usage, outputTokens: 10 });
		assert.doesNotMatch(JSON.stringify(stream), /never-copy/);
	});

	it("does not count repeated Responses items and final text twice", () => {
		const stream = new StreamDiagnostics("responses");
		const tool = { type: "function_call", call_id: secret, arguments: secret };
		const thought = { type: "reasoning", summary: [{ text: "💡" }], encrypted_content: secret };
		const output = [thought, tool, { type: "message", content: [{ text: "hey" }] }];
		for (const item of [
			{ type: "response.reasoning_summary_text.delta", delta: "💡" },
			{ type: "response.output_item.done", item: thought, output_index: 0 },
			{ type: "response.output_item.added", item: tool, output_index: 1 },
			{ type: "response.output_item.done", item: tool, output_index: 1 },
			{ type: "response.output_text.delta", delta: "hey" },
			{
				type: "response.completed",
				response: {
					status: "completed",
					output,
					usage: { input_tokens: 20, output_tokens: 4, input_tokens_details: { cached_tokens: 12 } },
				},
			},
		])
			stream.observe(JSON.stringify(item));
		const s = stream.snapshot();
		assert.equal(s.summary && s.encryptedContent, true);
		assert.equal(s.calls, 1);
		assert.equal(s.hasToolCallId, true);
		assert.equal(s.terminal, "response.completed");
		assert.equal(s.textBytes, 3);
		assert.equal(s.thoughtBytes, 4);
		assert.deepEqual(s.usage, { inputTokens: 20, outputTokens: 4, cachedTokens: 12 });
		assert.doesNotMatch(JSON.stringify(stream), /never-copy/);
	});

	it("never treats a Responses [DONE] sentinel as a response.completed event", () => {
		for (const terminal of [undefined, "response.incomplete", "response.failed"]) {
			const stream = new StreamDiagnostics("responses");
			if (terminal) stream.observe(JSON.stringify({ response: { usage: { output_tokens: 9 } } }), terminal);
			stream.observe("[DONE]");
			assert.equal(stream.snapshot().terminal, terminal);
			assert.deepEqual(stream.snapshot().usage, terminal ? { outputTokens: 9 } : undefined);
		}
	});

	it("bounds Chat indexes and never preserves arbitrary strings or malformed fields", () => {
		const chat = new StreamDiagnostics("openai");
		chat.observe(
			JSON.stringify({ choices: [{ delta: { tool_calls: Array.from({ length: 1000 }, (_, index) => ({ index })) } }] })
		);
		assert.equal(chat.snapshot().truncated, true);
		assert.equal(chat.snapshot().calls, 128);
		for (const t of ["vertex", "openai", "responses", "anthropic"] as const) {
			const stream = new StreamDiagnostics(t);
			for (const data of ["{", "null", "[]", "false", "13", JSON.stringify(secret)]) stream.observe(data);
			stream.observe('{"__proto__":{"thoughtSignature":"never-copy-this"},"constructor":"never-copy-this"}');
			const usage = {
				prompt_tokens: secret,
				input_tokens: [],
				promptTokenCount: -1,
				completion_tokens: 0.5,
				output_tokens: Number.MAX_VALUE,
			};
			stream.observe(
				JSON.stringify({
					type: secret,
					choices: [{ finish_reason: secret }],
					response: { status: secret, usage },
					usage,
					usageMetadata: usage,
					candidates: [{ finishReason: secret, content: { parts: [null, {}, true] } }],
				}),
				secret
			);
			stream.observe(JSON.stringify({ type: "message_delta", delta: { stop_reason: secret } }));
			stream.observe(JSON.stringify({ type: "response.failed", response: { status: secret } }));
			assert.equal(stream.snapshot().malformed, 6);
			assert.equal(stream.snapshot().finishReason, "other");
			assert.equal(stream.snapshot().usage, undefined);
			assert.equal(stream.snapshot().signature, false);
			assert.doesNotMatch(JSON.stringify(stream), /never-copy/);
		}
	});
});
