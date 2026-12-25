import assert from "node:assert/strict";
import { localTranscript, prepareLocalBinding } from "./localCompaction";
import { prepareCompactionBinding } from "./copilotCompaction";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { resolveModelPolicy } from "./modelPolicy";
import { openAIReplayPrefix } from "./replayFingerprint";
import { applyThinkingReplay } from "./thinkingReplay";
import { isReplayEntry, ThinkingReplayStore, type ThinkingReplayEntry } from "./thinkingReplayStore";

describe("Concurrent compaction and ordinary replies", () => {
	const modelId = "qwen4-max";
	const model = { id: modelId, object: "model", owned_by: "infini", created: 1 };
	const { profile } = resolveModelPolicy(
		model,
		model,
		{
			transport: "openai",
			endpointKind: "chat.completions",
			baseUrl: "https://cloud.infini-ai.com/maas/v1",
			source: "catalog",
		},
		{ tools: {}, images: {}, disabled: [], enabledReplay: [], explicitDisable: false }
	);
	const scope = "v3:" + "c".repeat(64);
	const user = (content: string): OpenAIChatMessage => ({ role: "user", content });
	const timestamp = "<current_datetime>2026-12-24T08:00:00Z</current_datetime>\n\n";
	const system: OpenAIChatMessage = { role: "system", content: "private-system" };
	const reminder = user("<system_reminder>\nprivate-reminder\n</system_reminder>");
	const prompt = user(timestamp + "read record");
	const answer: OpenAIChatMessage = { role: "assistant", content: "private-visible" };
	const call: OpenAIChatMessage = {
		role: "assistant",
		tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }],
	};
	const tool: OpenAIChatMessage = { role: "tool", tool_call_id: "c", content: "private-tool" };
	const source = [system, reminder, prompt, call, tool];
	const instruction = user(
		"Please create a detailed summary of the conversation so far. The history is being compacted so moving forward, respond only with the summary text."
	);
	const summary = "private-summary\nsecond line";
	const frame = (list = "<user_message>\nread record\n</user_message>", text = summary) =>
		user(
			"Some of the conversation history has been summarized to free up context.\n\n" +
				"You were originally given instructions from a user over one or more turns. Here were the user messages:\n" +
				list +
				"\n\nHere is a summary of the prior context:\n<summary>\n" +
				text +
				"\n</summary>\n"
		);
	const compacted = [system, frame(), reminder, answer, user("next")];
	let store: ThinkingReplayStore;
	let entries: readonly ThinkingReplayEntry[];
	let now: number;

	async function reload() {
		store = new ThinkingReplayStore({ now: () => now, ttlMs: 1000 });
		await store.initialize({
			load: async () => JSON.parse(JSON.stringify(entries)),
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
		now = 1;
		await reload();
	});
	function begin(messages: OpenAIChatMessage[], content: string, thought: string, localTranscript?: string) {
		const { turnId } = store.beginTurn({
			modelId,
			profileId: profile.id,
			replayScopeKey: scope,
			transport: "openai",
			carrier: "reasoning_content",
			captureAssistantMessages: true,
			allowsMissingReplayPayload: true,
			...openAIReplayPrefix(messages),
			bindCompaction: localTranscript
				? prepareLocalBinding(messages, localTranscript)
				: prepareCompactionBinding(messages),
			continuation: applyThinkingReplay({ modelId, profile, messages, replayScopeKey: scope, store, localTranscript })
				.continuation,
		});
		store.appendAssistantContent(turnId, content);
		if (thought) store.appendReasoning(turnId, thought);
		return turnId;
	}
	const reply = (history = source, thought = "original") => begin(history, "private-visible", thought);
	const summarize = (history = source) => begin([...history, instruction], summary, "summary-only");
	const replay = (messages = compacted, replayScopeKey = scope) =>
		applyThinkingReplay({ modelId, profile, messages, replayScopeKey, store });

	for (const summaryFirst of [false, true]) {
		it(
			"recovers only the surviving answer across reload, summary commits " + (summaryFirst ? "first" : "last"),
			async () => {
				const turns = [reply(), summarize()];
				if (summaryFirst) turns.reverse();
				await store.commit(turns[0]);
				assert.equal(replay().replayedCount, 0);
				await store.commit(turns[1]);
				assert.ok(entries.every(isReplayEntry));
				assert.doesNotMatch(JSON.stringify(entries), /private-/);
				await reload();
				assert.equal(replay().messages[3].reasoning_content, "original");
				assert.equal(replay().allRequiredReasoningReplayed, true);
				assert.equal(answer.reasoning_content, undefined);
				await store.commit(begin(compacted, "OK", "later"));
				await reload();
				const result = replay([...compacted, { role: "assistant", content: "OK" }]);
				assert.equal(result.replayedCount, 2);
				assert.equal(result.messages[3].reasoning_content, "original");
				assert.equal(result.messages[5].reasoning_content, "later");
			}
		);
	}
	it("never treats a user-provided summary, an aborted request or edited history as proof", async () => {
		await store.commit(reply());
		store.abort(summarize());
		assert.equal(replay().replayedCount, 0);
		await store.commit(summarize());
		for (const [index, replacement] of [
			[0, { ...system, content: "edited" }],
			[1, frame(undefined, "edited")],
			[1, frame("edited")],
			[2, user("edited")],
			[3, { ...answer, content: "edited" }],
			[3, call],
		] as const) {
			assert.equal(replay(compacted.with(index, replacement)).replayedCount, 0);
		}
		assert.equal(replay([system, frame(), reminder, user("branch"), answer]).replayedCount, 0);
		assert.equal(replay(compacted, "v3:" + "a".repeat(64)).replayedCount, 0);
		assert.equal(replay(compacted, "unidentified:" + "c".repeat(64)).replayedCount, 0);
		assert.equal(replay([system, frame(), reminder, answer, user("again"), answer]).replayedCount, 1);
	});
	it("does not transplant an answer from a different tool result or ambiguous source", async () => {
		const other = [...source.slice(0, -1), { ...tool, content: "changed" }];
		await store.commit(reply(other, "other"));
		await store.commit(summarize());
		assert.equal(replay().replayedCount, 0);
		await store.commit(reply());
		assert.equal(replay().messages[3].reasoning_content, "original");
		await store.commit(summarize(other));
		// A regenerated summary with the same text but different reasoning must
		// still block this target. Discarding its binding would select the other branch.
		await store.commit(begin([...other, instruction], summary, "regenerated"));
		await reload();
		assert.equal(replay().replayedCount, 0);
	});
	it("matches a second compaction to its own source, even when the visible answer repeats", async () => {
		await store.commit(reply());
		await store.commit(summarize());
		const next = [...compacted.slice(0, 4), user(timestamp + "read again"), call, tool];
		await store.commit(summarize(next));
		await store.commit(reply(next, "second"));
		await reload();
		const list = "<user_message>\nread record\n</user_message>\n<user_message>\nread again\n</user_message>";
		const second = frame(list, "second summary");
		assert.equal(replay(compacted.with(1, second)).replayedCount, 0);
		await store.commit(begin([...next, instruction], "second summary", "summary-only"));
		await reload();
		assert.equal(replay(compacted.with(1, second)).messages[3].reasoning_content, "second");
		assert.equal(replay(compacted).messages[3].reasoning_content, "original");
		assert.equal(
			replay(compacted.with(1, frame(list.replace("record", "changed"), "second summary"))).replayedCount,
			0
		);
	});
	it("preserves conflicts, expiry and empty observations", async () => {
		await store.commit(summarize());
		now += 500;
		await store.commit(reply(source, ""));
		assert.deepEqual(replay().emptyTurnIndexes, [3]);
		await store.commit(reply());
		assert.deepEqual(replay().conflictingAssistantMessageIndexes, [3]);
		now += 600;
		assert.deepEqual(replay().missingAssistantMessageIndexes, [3]);
	});
	it("matches the omitted middle only for an exact host projection and valid persisted digests", async () => {
		const long = [
			system,
			reminder,
			user(timestamp + "start"),
			answer,
			user(timestamp + "a".repeat(100000)),
			answer,
			user(timestamp + "middle"),
			answer,
			prompt,
			call,
			tool,
		];
		const list =
			"<user_message>\nstart\n</user_message>\n... 1 messages omitted ...\n<user_message>\nmiddle\n</user_message>\n<user_message>\nread record\n</user_message>";
		await store.commit(reply(long));
		await store.commit(summarize(long));
		await reload();
		assert.equal(replay(compacted.with(1, frame(list))).messages[3].reasoning_content, "original");
		assert.equal(replay(compacted.with(1, frame(list.replace("1 messages", "2 messages")))).replayedCount, 0);
		const entry = entries.find((e) => e.compaction)!;
		assert.ok(isReplayEntry(entry));
		assert.ok(!isReplayEntry({ ...entry, compaction: { ...entry.compaction, source: "invalid" } }));
		assert.ok(!isReplayEntry({ ...entry, compaction: { ...entry.compaction, target: undefined } }));
		assert.ok(!isReplayEntry({ ...entry, compaction: { ...entry.compaction, target: "fake" } }));
	});
	it("keeps short users before an oversized middle prompt and binds the exact omission position", async () => {
		const line = (value: string) => "<user_message>\n" + value + "\n</user_message>";
		const prompts = ["start", "older", "newer", "x".repeat(165000), "pending"];
		const history = [system, reminder, ...prompts.flatMap((v) => [user(timestamp + v), answer]).slice(0, -1)];
		await store.commit(reply(history));
		await store.commit(summarize(history));
		await reload();
		const gap = "... 1 messages omitted ...";
		const projected = [line("start"), line("older"), line("newer"), gap, line("pending")];
		const restore = (list: string[]) => replay(compacted.with(1, frame(list.join("\n"))));
		assert.equal(restore(projected).messages[3].reasoning_content, "original");
		assert.equal(restore([line("start"), gap, line("older"), line("newer"), line("pending")]).replayedCount, 0);
		assert.equal(restore(projected.with(1, line("edited"))).replayedCount, 0);
		assert.equal(restore(projected.with(3, "... 2 messages omitted ...")).replayedCount, 0);
		assert.doesNotMatch(JSON.stringify(entries), /x{100}/);
	});

	it("preserves the location of earlier gaps across a second compaction", async () => {
		const prior =
			"<user_message>\nfirst\n</user_message>\n<user_message>\nsecond\n</user_message>\n... 2 messages omitted ...\n<user_message>\nlast\n</user_message>";
		const history = [system, frame(prior), reminder, answer, user(timestamp + "x".repeat(100000)), answer, prompt];
		await store.commit(reply(history));
		await store.commit(summarize(history));
		await reload();
		const next = prior + "\n... 1 messages omitted ...\n<user_message>\nread record\n</user_message>";
		assert.equal(replay(compacted.with(1, frame(next))).messages[3].reasoning_content, "original");
		assert.equal(replay(compacted.with(1, frame(next.replace("2 messages", "1 messages")))).replayedCount, 0);
	});

	it("carries prior omissions forward and matches the host's clipped final user prompt", async () => {
		const first = "<user_message>\nfirst\n</user_message>";
		const prior = first + "\n... 2 messages omitted ...\n<user_message>\nlast\n</user_message>";
		const long = [system, frame(prior), reminder, answer, user(timestamp + "a".repeat(90_000))];
		await store.commit(reply(long));
		await store.commit(summarize(long));
		await reload();
		const clip = "<user_message>\n" + "a".repeat(23_984) + "...<truncated>...\n</user_message>";
		const list = first + "\n... 3 messages omitted ...\n" + clip;
		assert.equal(replay(compacted.with(1, frame(list))).messages[3].reasoning_content, "original");
		assert.equal(replay(compacted.with(1, frame(list.replace("truncated", "edited")))).replayedCount, 0);
		assert.doesNotMatch(JSON.stringify(entries), /a{80}/);
	});

	it("replays a full retained tool chain, including parallel calls, but never crosses a changed result", async () => {
		const parent = [system, reminder, prompt];
		const after = [system, frame(), reminder];
		const second = { ...call.tool_calls![0], id: "d" };
		const parallel = { ...call, tool_calls: [call.tool_calls![0], second] };
		const outputs = [tool, { ...tool, tool_call_id: "d", content: "private-second" }];
		const nextCall = { ...call, tool_calls: [{ ...second, id: "e" }] };
		const lastResult = { ...tool, tool_call_id: "e", content: "private-last" };
		const record = async (history: OpenAIChatMessage[], ids: string[], thought: string) => {
			const id = begin(history, "", thought);
			for (const key of ids) store.recordToolCall(id, key, "read", {});
			await store.commit(id);
		};
		await record(parent, ["c", "d"], "parallel");
		const pair = [parallel, ...outputs];
		await record([...parent, ...pair], ["e"], "next");
		const all = [...pair, nextCall, lastResult];
		await store.commit(reply([...parent, ...all], "final"));
		await store.commit(summarize(parent));
		await reload();
		const retained = [...after, ...all, answer, user("again")];
		const result = replay(retained);
		assert.deepEqual(
			result.messages.filter((x) => x.role === "assistant").map((x) => x.reasoning_content),
			["parallel", "next", "final"]
		);
		assert.equal(replay(retained.with(4, { ...tool, content: "edited" })).replayedCount, 1);
		assert.equal(replay(retained.with(3, call)).replayedCount, 0);
		assert.equal(replay(retained.with(7, { ...lastResult, content: "edited" })).replayedCount, 2);
		assert.equal(replay(retained.with(3, { ...parallel, tool_calls: [second, call.tool_calls![0]] })).replayedCount, 0);
		assert.doesNotMatch(JSON.stringify(entries), /private-/);
		const entry = entries.find((e) => e.continuation)!;
		assert.ok(isReplayEntry(entry));
		assert.ok(!isReplayEntry({ ...entry, continuation: { ...entry.continuation, sourceTools: "bad" } }));
	});

	it("keeps a summary with two different source histories ambiguous after eviction and reload", async () => {
		await store.commit(reply());
		await store.commit(summarize());
		now += 500;
		const other = [...source.slice(0, -1), { ...tool, content: "other result" }];
		await store.commit(reply(other, "other"));
		await store.commit(summarize(other));
		assert.equal(replay().replayedCount, 0);
		now += 600;
		await reload();
		assert.equal(replay().replayedCount, 0);
		await store.commit(summarize(other));
		assert.equal(replay().replayedCount, 0);
	});

	it("counts a pending long prompt once when a blocking summary already includes it", async () => {
		const first = "<user_message>\nfirst\n</user_message>";
		const longUser = user(timestamp + "x".repeat(82000));
		const clipped = "<user_message>\n" + "x".repeat(23984) + "...<truncated>...\n</user_message>";
		const earlier = frame(first + "\n" + clipped);
		const prefix = [system, earlier, reminder, longUser, answer, prompt];
		await store.commit(summarize(prefix));
		await store.commit(reply(prefix));
		await reload();
		const list = first + "\n... 1 messages omitted ...\n<user_message>\nread record\n</user_message>";
		assert.equal(replay(compacted.with(1, frame(list))).messages[3].reasoning_content, "original");
		assert.equal(replay(compacted.with(1, frame(list.replace("1 messages", "2 messages")))).replayedCount, 0);
		assert.doesNotMatch(JSON.stringify(entries), /x{100}/);
	});
	it("counts an intentional repeat after an assistant answer as another user message", async () => {
		const prefix = [system, frame(), reminder, answer, prompt];
		await store.commit(summarize(prefix));
		await store.commit(reply(prefix));
		await reload();
		const line = "<user_message>\nread record\n</user_message>";
		assert.equal(replay(compacted.with(1, frame(line + "\n" + line))).messages[3].reasoning_content, "original");
		assert.equal(replay().replayedCount, 0);
	});

	describe("Local background summaries", () => {
		const id = "555950fd-f06e-45ce-8f30-f31517853fc7";
		const memory = user("<userMemory>private</userMemory>\n<repoMemory>private</repoMemory>");
		const pending = user("<context>date</context>\n<userRequest>read file</userRequest>\n");
		const history = [system, memory, user("previous private request"), answer, pending];
		const path = localTranscript("/workspace/extension", id, history)!;
		const instruction = user(
			"The conversation has grown too large for the context window and must be compacted now.\n\n" +
				"Instructions\nDo NOT call any tools. Your ONLY task right now is to produce a comprehensive summary of the conversation so far.\n"
		);
		const body = "<analysis>scratch</analysis>\n<summary>\n" + summary + "\n</summary>";
		const hint =
			'\nIf you need specific details from before compaction (such as exact code snippets, error messages, tool results, or content you previously generated), use the read_file tool to look up the full uncompacted conversation transcript at: "' +
			path +
			'"' +
			'\nAt the time this summary was created, the transcript had 15 lines.\nExample usage: read_file(filePath: "' +
			path +
			'")';
		const localFrame = (suffix = hint) =>
			user("<conversation-summary>\n" + summary + suffix + "\n</conversation-summary>\n");
		const kept = [system, memory, localFrame(), pending, answer, user("next")];
		const generate = (source = history, output = body) => begin([...source, instruction], output, "summary-only", path);
		const restore = (messages = kept, replayScopeKey = scope, transcript: string | undefined = path) =>
			applyThinkingReplay({ modelId, profile, messages, store, replayScopeKey, localTranscript: transcript });

		it("matches the rendered summary, workspace and pending user across reload, independently of commit order", async () => {
			assert.ok(path);
			assert.equal(localTranscript(undefined, id, history), undefined);
			assert.equal(localTranscript("/workspace", "../other", history), undefined);
			assert.equal(localTranscript("/workspace", id, source), undefined);
			await store.commit(generate());
			assert.equal(restore().replayedCount, 0);
			await store.commit(reply(history));
			await reload();
			assert.equal(restore().messages[4].reasoning_content, "original");
			assert.equal(restore(kept.with(2, localFrame(""))).replayedCount, 1);
			assert.equal(restore(kept.with(2, localFrame("")), scope, path + "changed").replayedCount, 0);
			assert.equal(restore(kept.with(2, localFrame(hint.replace(/\nAt the time.*lines\./, "")))).replayedCount, 1);
			assert.equal(replay(kept).replayedCount, 0);
			assert.equal(restore(kept, "v3:" + "a".repeat(64)).replayedCount, 0);
			assert.equal(restore(kept, scope, path + "changed").replayedCount, 0);
			assert.ok(entries.every(isReplayEntry));
			assert.doesNotMatch(JSON.stringify(entries), /private|scratch|workspace|555950fd/);
			now += 1100;
			assert.equal(restore().replayedCount, 0);
		});
		it("does not use edited context, mismatched transcript hints, or an incomplete or ambiguous summary", async () => {
			await store.commit(reply(history));
			store.abort(generate());
			for (const invalid of ["", "text", "<summary>  </summary>", body.slice(0, -2), body + body]) {
				assert.equal(prepareLocalBinding([...history, instruction], path)?.(invalid), undefined);
			}
			assert.equal(prepareLocalBinding([...history, user("quoted " + instruction.content)], path), undefined);
			assert.equal(prepareLocalBinding([...history, call, tool, instruction], path), undefined);
			assert.equal(restore().replayedCount, 0);
			await store.commit(generate());
			for (const [index, changed] of [
				[0, { ...system, content: "other" }],
				[1, user("other")],
				[2, user("edited")],
				[2, localFrame("extra")],
				[2, localFrame(hint.replace(id, "other"))],
				[2, localFrame(hint.replace("15 lines.", "15 lines.\nedited"))],
				[3, user("new")],
				[4, { ...answer, content: "rewritten" }],
			] as const)
				assert.equal(restore(kept.with(index, changed)).replayedCount, 0);
			await store.commit(generate(history.with(2, user("branch"))));
			await reload();
			assert.equal(restore().replayedCount, 0);
		});
		it("verifies an interrupted Local tool round after restart without rewriting the user message", async () => {
			const reminder =
				"<context>\nThe current date is 2026-12-25.\n</context>\n<reminderInstructions>\nRead only.\n</reminderInstructions>\n";
			const request = "<userRequest>\nRead the file.\n</userRequest>\n";
			const original = user(reminder + request);
			const next = user(reminder + "<userRequest>\nRepeat.\n</userRequest>\n");
			const h = history.with(-1, original);
			const invoke = begin(h, "", "tool thought", path);
			store.recordToolCall(invoke, "c", "read", {});
			await store.commit(invoke);
			await store.commit(generate(h));
			const followUp = [system, memory, localFrame(), original, call, tool, next];
			await store.commit(begin(followUp, "private-visible", "recovered", path));
			await reload();
			const resumed = [...followUp.with(3, user(request)), answer, user("continue")];
			const result = restore(resumed);
			assert.equal(result.messages[4].reasoning_content, "tool thought");
			assert.equal(result.messages[7].reasoning_content, "recovered");
			assert.equal(result.messages[3].content, request);
			assert.equal(restore(resumed.with(3, user(request.replace("file", "folder")))).replayedCount, 0);
			assert.equal(restore(resumed.with(6, user(String(next.content).replace("2026", "2025")))).replayedCount, 0);
			assert.equal(restore(resumed.with(6, user("unverified"))).replayedCount, 0);
			assert.equal(restore(resumed.with(4, { ...call, content: "other" })).replayedCount, 0);
			assert.equal(restore(resumed.with(5, { ...tool, content: "changed" })).replayedCount, 1);
			assert.equal(restore(resumed.with(7, { ...answer, content: "changed" })).replayedCount, 1);
		});

		it("follows each complete ordinary reply and tool result while the summary is pending", async () => {
			const first = [...history, answer, user("second request")];
			const second = [...first, call, tool];
			await store.commit(reply(history));
			const invoke = begin(first, "", "tool thought", path);
			store.recordToolCall(invoke, "c", "read", {});
			await store.commit(invoke);
			await store.commit(begin(second, "private-visible", "after tool", path));
			await store.commit(generate());
			await reload();
			const after = [...kept.slice(0, 4), ...second.slice(history.length), answer, user("next")];
			assert.deepEqual(
				restore(after)
					.messages.filter((m) => m.role === "assistant")
					.map((m) => m.reasoning_content),
				["original", "tool thought", "after tool"]
			);
			assert.equal(restore(after.with(5, user("edit"))).replayedCount, 1);
			assert.equal(
				restore(after.with(6, { ...call, tool_calls: [{ ...call.tool_calls![0], id: "other" }] })).replayedCount,
				1
			);
			assert.equal(restore(after.with(7, { ...tool, content: "changed" })).replayedCount, 2);
		});
	});
});
