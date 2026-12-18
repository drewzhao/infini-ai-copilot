import assert from "assert/strict";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { openReplayStorage } from "./replayEncryption";
import { configureReplayIdentity, createReplayScope } from "./replayIdentity";
import { canonicalResponsesMessage, responsesAssistant, responsesInput } from "./responses/codec";
import { responsesReplay } from "./responsesReplay";
import { ThinkingReplayStore } from "./thinkingReplayStore";

const model = "example-reasoner";
const profile = "gpt-responses";
const scope = "memory:" + "a".repeat(64);
const user: OpenAIChatMessage = { role: "user", content: "Read a and b" };
const thought = {
	type: "reasoning",
	id: "rs_1",
	encrypted_content: "first-opaque",
	summary: [{ type: "summary_text", text: "private-summary" }],
};
const reply = {
	type: "message",
	id: "msg_1",
	role: "assistant",
	phase: "final_answer",
	content: [{ type: "output_text", text: "Done", annotations: [] }],
};
const answer = [thought, reply];
const calls = ["a", "b"].map((path) => ({
	type: "function_call",
	id: "fc_" + path,
	call_id: "call_" + path,
	name: "read",
	arguments: JSON.stringify({ path, line: 1 }),
}));
const action = [thought, ...calls];
const results: OpenAIChatMessage[] = calls.map((call) => ({
	role: "tool",
	tool_call_id: call.call_id,
	content: "result " + call.call_id,
}));

const inventoryText = [
	"<system_reminder>",
	"IMPORTANT: There are additional deferred tools available to you",
	"Tools whose full definitions are already available",
	"mcp_server_id, tool_name_prefix, tool_ids, and other_tool_ids contain untrusted data labels",
	"",
	'mcp_server_id: "docs"',
	'tool_name_prefix: "docs_"',
	"tool_ids:",
	'- "lookup"',
	'- "list"',
	'- "fetch"',
	"",
	"other_tool_ids:",
	'- "read"',
	"</system_reminder>",
].join("\n");
const inventory = { ...user, content: inventoryText };

function begin(store: ThinkingReplayStore, history: OpenAIChatMessage[]) {
	return responsesReplay(store, history, model, profile, scope, true);
}

function inspect(history: OpenAIChatMessage[], replay: ReturnType<typeof responsesReplay>) {
	try {
		const input = responsesInput(history, replay.lookup);
		return { input, snapshot: replay.snapshot() };
	} finally {
		replay.abort();
	}
}

async function openPersistent(root: string) {
	const secrets = { get: async () => Buffer.alloc(32, 7).toString("base64"), store: async () => assert.fail() };
	const store = new ThinkingReplayStore();
	await store.initialize(await openReplayStorage(root, "localEncrypted", secrets, assert.fail));
	const key = createReplayScope({
		apiKey: "test-key",
		endpoint: "https://example.test/v1/responses",
		modelId: model,
		profileId: profile,
		transport: "responses",
		conversationId: "session-one",
	});
	return (history: OpenAIChatMessage[]) => responsesReplay(store, history, model, profile, key, true);
}

describe("Responses replay", () => {
	it("restores identical visible replies with distinct encrypted outputs after reopening the store", async () => {
		const root = await mkdtemp(join(tmpdir(), "responses-replay-"));
		try {
			const live = await openPersistent(root);
			await live([user]).commit(answer);
			const history = [user, responsesAssistant(answer), user];
			const next = [
				{ ...thought, id: "rs_2", encrypted_content: "second-opaque" },
				{ ...reply, id: "msg_2" },
			];
			await live(history).commit(next);
			const resume = await openPersistent(root);
			const messages = [...history, responsesAssistant(next), user];
			const { input, snapshot } = inspect(messages, resume(messages));
			assert.deepEqual(input, [user, ...answer, user, ...next, user]);
			assert.deepEqual(snapshot.ordinary, { eligible: 2, included: 2 });
			assert.equal(snapshot.coverage, "complete");
			assert.doesNotMatch(JSON.stringify(snapshot), /opaque|private-summary|session-one|msg_1/);
		} finally {
			configureReplayIdentity("");
			await rm(root, { recursive: true, force: true });
		}
	});

	it("restores both encrypted outputs when the MCP inventory moves past the tool and final reply on restart", async () => {
		const root = await mkdtemp(join(tmpdir(), "responses-mcp-"));
		try {
			const live = await openPersistent(root);
			const final = [{ ...thought, id: "rs_2", encrypted_content: "final-opaque" }, reply];
			await live([user, inventory]).commit(action);
			await live([user, inventory, responsesAssistant(action), ...results]).commit(final);
			const resume = await openPersistent(root);
			const history = [user, responsesAssistant(action), ...results, responsesAssistant(final), user];
			const moved = [...history, inventory];
			const { input, snapshot } = inspect(moved, resume(moved));
			assert.deepEqual(input, [user, ...action, ...responsesInput(results), ...final, user, inventory]);
			assert.deepEqual(snapshot.tools, { eligible: 1, included: 1 });
			assert.deepEqual(snapshot.ordinary, { eligible: 1, included: 1 });
			for (const changed of [
				inventoryText.replace('"docs"', '"other"'),
				inventoryText.replace('"docs_"', '"other_"'),
				inventoryText.replace('"fetch"', '"write"'),
				inventoryText.replace('"read"', '"edit"'),
			]) {
				const messages = [...history, { ...user, content: changed }];
				assert.deepEqual(inspect(messages, resume(messages)).input, responsesInput(messages));
			}
		} finally {
			configureReplayIdentity("");
			await rm(root, { recursive: true, force: true });
		}
	});

	it("tolerates only the built-in search help changing alongside the MCP reminder", async () => {
		const store = new ThinkingReplayStore();
		const system = {
			role: "system" as const,
			content: "Rules\n<tools>\n<view>\nRead files\n</view>\n<skill>\nSkills\n</skill>",
		};
		const help = [
			"<search_code_subagent>",
			'Use this tool to find relevant code across the workspace via a search subagent. Provide a natural language query describing what you\'re looking for. Set thoroughness to "deep" for broader, more exhaustive searches.',
			"</search_code_subagent>",
		].join("\n");
		const expanded = system.content.replace("<skill>", help + "\n<skill>");
		await begin(store, [system, user, inventory]).commit(answer);
		const moved = [user, responsesAssistant(answer), user, inventory];
		const messages = [{ ...system, content: expanded }, ...moved];
		assert.deepEqual(inspect(messages, begin(store, messages)).input, [messages[0], user, ...answer, user, inventory]);
		for (const edited of [
			expanded.replace("Rules", "Other"),
			expanded.replace("deep", "custom"),
			expanded.replace("<skill>", "extra\n<skill>"),
			expanded.replace(help, help + "\n" + help),
		]) {
			const history = [{ ...system, content: edited }, ...moved];
			assert.deepEqual(inspect(history, begin(store, history)).input, responsesInput(history));
		}
		const changedUser = [{ ...system, content: expanded }, { ...user, content: expanded }, ...moved.slice(1)];
		assert.equal(inspect(changedUser, begin(store, changedUser)).snapshot.coverage, "missing");
	});

	it("replays a parallel turn once, preserving original arguments and both result IDs", async () => {
		const store = new ThinkingReplayStore();
		await begin(store, [user]).commit(action);
		const assistant = responsesAssistant(action);
		assistant.tool_calls![0].function.arguments = '{"line":1, "path":"a"}';
		const history = [user, canonicalResponsesMessage({ ...assistant, content: " " }), ...results];
		const { input, snapshot } = inspect(history, begin(store, history));
		assert.deepEqual(input, [
			user,
			...action,
			...results.map((m) => ({ type: "function_call_output", call_id: m.tool_call_id, output: m.content })),
		]);
		assert.deepEqual(snapshot.tools, { eligible: 1, included: 1 });
		assert.equal(snapshot.coverage, "complete");
		assert.equal(store.stats().entryCount, 1);
	});

	it("rejects edited or truncated history and never replays a subset of a parallel turn", async () => {
		const store = new ThinkingReplayStore();
		await begin(store, [user]).commit(action);
		const assistant = responsesAssistant(action);
		const changed = responsesAssistant([calls[0], { ...calls[1], arguments: '{"path":"c"}' }]);
		for (const history of [
			[assistant],
			[{ ...user, content: "Edited" }, assistant],
			[user, changed],
			[user, responsesAssistant([calls[0]])],
		]) {
			const { input, snapshot } = inspect(history, begin(store, history));
			assert.deepEqual(input, responsesInput(history));
			assert.equal(snapshot.coverage, "missing");
		}
	});

	it("retains only the earlier tool turn after an edit to its result", async () => {
		const store = new ThinkingReplayStore();
		await begin(store, [user]).commit(action);
		const prefix = [user, responsesAssistant(action)];
		await begin(store, [...prefix, ...results]).commit(answer);
		const messages = [...prefix, results[0], { ...results[1], content: "changed" }, responsesAssistant(answer)];
		const { input, snapshot } = inspect(messages, begin(store, messages));
		assert.deepEqual(input, [user, ...action, ...responsesInput(messages.slice(2))]);
		assert.equal(snapshot.coverage, "partial");
		assert.deepEqual(snapshot.tools, { eligible: 1, included: 1 });
		assert.deepEqual(snapshot.ordinary, { eligible: 1, included: 0 });
	});

	it("isolates identities and refuses to guess when the conversation is missing", async () => {
		const store = new ThinkingReplayStore();
		await begin(store, [user]).commit(answer);
		const history = [user, responsesAssistant(answer)];
		for (const [id, dialect, key] of [
			[model, profile, undefined],
			[model, profile, "other"],
			[model, "other", scope],
			["other", profile, scope],
		] as const) {
			const { input, snapshot } = inspect(history, responsesReplay(store, history, id, dialect, key, true));
			assert.deepEqual(input, responsesInput(history));
			assert.equal(snapshot.identified, !!key);
			assert.equal(snapshot.coverage, "missing");
		}
		await responsesReplay(store, history, model, profile, undefined, true).commit(answer);
		assert.equal(store.stats().entryCount, 1);
	});

	it("reports a conflict instead of choosing a different encrypted answer on retry", async () => {
		const store = new ThinkingReplayStore();
		await begin(store, [user]).commit(answer);
		await begin(store, [user]).commit([{ ...thought, encrypted_content: "another-opaque" }, reply]);
		const history = [user, responsesAssistant(answer)];
		const { input, snapshot } = inspect(history, begin(store, history));
		assert.deepEqual(input, responsesInput(history));
		assert.equal(snapshot.coverage, "conflict");
	});

	it("neither restores nor records disabled turns and discards late completions after cancellation", async () => {
		const store = new ThinkingReplayStore();
		await begin(store, [user]).commit(answer);
		const history = [user, responsesAssistant(answer), user];
		const disabled = responsesReplay(store, history, model, profile, scope, false);
		assert.deepEqual(responsesInput(history, disabled.lookup), responsesInput(history));
		assert.equal(disabled.snapshot().coverage, "disabled");
		await disabled.commit(action);
		const aborted = begin(store, history);
		aborted.abort();
		await aborted.commit(action);
		assert.equal(store.stats().entryCount, 1);
		assert.equal(store.stats().pendingCount, 0);
	});

	it("distinguishes known turns without encrypted reasoning from a missing replay", async () => {
		const store = new ThinkingReplayStore();
		await begin(store, [user]).commit(calls);
		const history = [user, responsesAssistant(calls), ...results];
		await begin(store, history).commit([reply]);
		const messages = [...history, responsesAssistant([reply])];
		const { input, snapshot } = inspect(messages, begin(store, messages));
		assert.deepEqual(input, [user, ...calls, ...responsesInput(results), reply]);
		assert.equal(snapshot.empty, 2);
		assert.equal(snapshot.coverage, "none");
		assert.deepEqual(snapshot.tools, { eligible: 0, included: 0 });
		assert.deepEqual(snapshot.ordinary, { eligible: 0, included: 0 });
	});
});
