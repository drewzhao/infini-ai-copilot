import assert from "node:assert/strict";
import { nativeReplay } from "./nativeReplay";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { responsesAssistant, responsesInput, type ResponsesOutputItem } from "./responses/codec";
import { responsesReplay } from "./responsesReplay";
import { ThinkingReplayStore, type ThinkingReplayEntry } from "./thinkingReplayStore";
import { vertexCodec, vertexContents } from "./vertex/codec";
import type { VertexOutput } from "./vertex/vertexTypes";

const identity = "v3:" + "d".repeat(64);
const user = (content: string): OpenAIChatMessage => ({ role: "user", content });
const system: OpenAIChatMessage = { role: "system", content: "system" };
const reminder = user("<system_reminder>\nfixed instruction\n</system_reminder>");
const prompt = user("<current_datetime>2026-12-24T08:00:00Z</current_datetime>\n\nread record");
const original = [system, reminder, prompt];
const instruction = user(
	"Please create a detailed summary of the conversation so far. The history is being compacted so moving forward, respond only with the summary text."
);
const summary = "Read the requested record.\nKeep the reference.";
const frame = (body = summary) =>
	user(
		"Some of the conversation history has been summarized to free up context.\n\n" +
			"You were originally given instructions from a user over one or more turns. Here were the user messages:\n" +
			"<user_message>\nread record\n</user_message>\n\nHere is a summary of the prior context:\n<summary>\n" +
			body +
			"\n</summary>\n"
	);
const compacted = [system, frame(), reminder];
const result: OpenAIChatMessage = { role: "tool", tool_call_id: "call1", content: "record A" };
const next = user("continue");

type Turn<T> = ReturnType<typeof nativeReplay<T>>;

function checkCompaction<T>(
	name: string,
	adapter: {
		begin(store: ThinkingReplayStore, messages: OpenAIChatMessage[], scope: string | undefined): Turn<T>;
		reply(content: string, payload: string): T[];
		action: T[];
		project(output: T[]): OpenAIChatMessage;
		wire(messages: OpenAIChatMessage[], lookup: Turn<T>["lookup"]): string[];
	}
) {
	describe(name + " native replay across Copilot compaction", () => {
		const output = adapter.reply("record A", "ordinary-proof");
		const digest = adapter.reply(summary, "summary-proof");
		const answer = adapter.project(output);
		const call = adapter.project(adapter.action);
		const suffix = [call, result, answer, next];
		let store: ThinkingReplayStore;
		let entries: readonly ThinkingReplayEntry[];
		async function reopen() {
			store = new ThinkingReplayStore();
			await store.initialize({
				load: async () => structuredClone(entries),
				append: async (batch) => {
					entries = [...entries, ...batch];
				},
				save: async (batch) => {
					entries = batch;
				},
				clear: async () => {
					entries = [];
				},
			});
		}
		beforeEach(async () => {
			entries = [];
			await reopen();
		});
		function read(history: OpenAIChatMessage[], scope: string | undefined = identity) {
			const turn = adapter.begin(store, history, scope);
			try {
				return adapter.wire(history, turn.lookup);
			} finally {
				turn.abort();
			}
		}
		const commit = (history: OpenAIChatMessage[], items: T[]) => adapter.begin(store, history, identity).commit(items);

		for (const summaryFirst of [true, false]) {
			it(
				"recovers only the retained ordinary reply after reload, summary commits " + (summaryFirst ? "first" : "last"),
				async () => {
					const reply = adapter.begin(store, original, identity);
					const compact = adapter.begin(store, [...original, instruction], identity);
					const history = [...compacted, answer, next];
					if (summaryFirst) await compact.commit(digest);
					else await reply.commit(output);
					assert.deepEqual(read(history), []);
					if (summaryFirst) await reply.commit(output);
					else await compact.commit(digest);
					await reopen();
					assert.deepEqual(read(history), ["ordinary-proof"]);
					assert.deepEqual(read([...original, answer, next]), ["ordinary-proof"]);
				}
			);
		}

		it("preserves a retained call, its result and the subsequent ordinary reply across reload", async () => {
			const compact = adapter.begin(store, [...original, instruction], identity);
			await commit(original, adapter.action);
			await commit([...original, call, result], output);
			await compact.commit(digest);
			await reopen();
			assert.deepEqual(read([...original, ...suffix]), ["call-proof", "ordinary-proof"]);
			assert.deepEqual(read([...compacted, call, result]), ["call-proof"]);
			assert.deepEqual(read([...compacted, ...suffix]), ["call-proof", "ordinary-proof"]);
			const edited = structuredClone(call);
			edited.tool_calls![0].function.arguments = '{"path":"b"}';
			assert.deepEqual(read([...compacted, edited, result, answer, next]), []);
			// Editing a result invalidates the next answer but leaves the preceding call unchanged.
			assert.deepEqual(read([...compacted, call, { ...result, content: "record B" }, answer, next]), ["call-proof"]);
			assert.deepEqual(read([system, frame("forged"), reminder, ...suffix]), []);
			assert.deepEqual(read([...compacted, ...suffix]), ["call-proof", "ordinary-proof"]);
		});

		it("rejects forged summaries, changed replies and a different session", async () => {
			await commit(original, output);
			const history = [...compacted, answer, next];
			assert.deepEqual(read(history), []);
			await commit([...original, instruction], digest);
			assert.deepEqual(read(history.with(1, frame(summary + " edited"))), []);
			assert.deepEqual(read(history.with(3, { ...answer, content: "record B" })), []);
			assert.deepEqual(read(history, "v3:" + "a".repeat(64)), []);
			assert.deepEqual(read(history), ["ordinary-proof"]);
		});

		it("does not recover compacted outputs without a trusted conversation identity", async () => {
			for (const scope of [undefined, "unidentified:" + "d".repeat(64)]) {
				await adapter.begin(store, original, scope).commit(output);
				await adapter.begin(store, [...original, instruction], scope).commit(digest);
				const history = [...compacted, answer, next];
				const turn = adapter.begin(store, history, scope);
				try {
					assert.deepEqual(adapter.wire(history, turn.lookup), []);
				} finally {
					turn.abort();
				}
			}
		});
	});
}

checkCompaction<VertexOutput>("Gemini", {
	begin: (store, history, scope) => nativeReplay(vertexCodec, store, history, "gemini-example", "vertex", scope, true),
	reply: (text, thoughtSignature) => [{ part: { text } }, { part: { text: "", thoughtSignature } }],
	action: [
		{
			callId: "call1",
			part: { functionCall: { name: "read", args: { path: "a" }, id: "native1" }, thoughtSignature: "call-proof" },
		},
	],
	project: vertexCodec.project,
	wire: (messages, lookup) =>
		vertexContents(messages, lookup).contents.flatMap((m) =>
			m.parts.flatMap((p) => ("thoughtSignature" in p && p.thoughtSignature ? [p.thoughtSignature] : []))
		),
});

const reasoning = (encrypted_content: string) => ({ type: "reasoning", encrypted_content, summary: [] });
checkCompaction<ResponsesOutputItem>("Responses", {
	begin: (store, history, scope) => responsesReplay(store, history, "gpt-example", "gpt-responses", scope, true),
	reply: (text, proof) => [
		reasoning(proof),
		{ type: "message", role: "assistant", content: [{ type: "output_text", text }] },
	],
	action: [
		reasoning("call-proof"),
		{ type: "function_call", call_id: "call1", name: "read", arguments: '{"path":"a"}' },
	],
	project: responsesAssistant,
	wire: (messages, lookup) =>
		responsesInput(messages, lookup).flatMap((x) =>
			x && typeof x === "object" && "encrypted_content" in x && typeof x.encrypted_content === "string"
				? [x.encrypted_content]
				: []
		),
});
