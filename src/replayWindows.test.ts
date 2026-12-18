import assert from "assert/strict";
import { randomUUID } from "crypto";
import { mkdtemp, readFile, rm, readdir } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { isPersistentReplayScope } from "./replayIdentity";
import { copilotReplayStore, initializeWindowReplay, windowReplay } from "./windowReplay";

const identity = {
	apiKey: "private-key",
	deploymentId: "deployment",
	endpoint: "https://example.test/v1",
	modelId: "model",
	transport: "openai" as const,
	profileId: "profile",
};
const secrets = { get: async () => Buffer.alloc(32, 7).toString("base64"), store: async () => assert.fail() };
function context(id: unknown, thinking: unknown = true, fields = {}) {
	const { store, replayScopeKey, sessionId } = windowReplay(
		{
			modelOptions: { _conversationId: id, _enableThinking: thinking },
		},
		{ ...identity, ...fields },
		false
	);
	const target = { ...identity, replayScopeKey, carrier: "reasoning_content" as const };
	return {
		scope: replayScopeKey,
		shared: store === copilotReplayStore,
		affinity: sessionId,
		read: () => store.lookup({ ...target, callId: "call" })?.reasoningContent,
		async commit(text: string) {
			const turn = store.beginTurn(target);
			store.recordToolCall(turn.turnId, "call");
			store.appendReasoning(turn.turnId, text);
			await store.commit(turn.turnId);
		},
	};
}

describe("Copilot replay across serving windows", () => {
	let root: string;
	const id = randomUUID();
	const start = (workspace: string, global = "profile", memory = false) =>
		initializeWindowReplay(
			join(root, workspace),
			join(root, global),
			memory ? "memory" : "localEncrypted",
			secrets,
			assert.fail
		);
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "genstudio-window-"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("recovers only the matching session when a folderless window takes over, then switches back", async () => {
		await start("folder");
		const first = context(id);
		assert.ok(first.shared);
		await first.commit("original");
		const local = context(id, false);
		await local.commit("workspace-only");
		await start("profile");
		assert.equal(context(id).read(), "original");
		assert.deepEqual(context(id).affinity, first.affinity);
		assert.equal(context(id, false).read(), undefined);
		assert.equal(context(randomUUID()).read(), undefined);
		for (const field of Object.keys(identity)) {
			assert.equal(context(id, true, { [field]: "another" }).read(), undefined, field);
		}
		const second = randomUUID();
		await context(second).commit("second");
		await start("folder");
		assert.equal(context(second).read(), "second");
		assert.equal(context(id, false).read(), "workspace-only");
		await start("folder", "different-profile");
		assert.equal(context(id).read(), undefined);
		const ciphertext = await readFile(join(root, "profile", "copilot-sessions", "thinking-replay-v3.jsonl"), "utf8");
		for (const sensitive of [id, "original", "private-key", "workspace-only"])
			assert.ok(!ciphertext.includes(sensitive));
	});

	it("keeps ambiguous host hints local and never persists an unidentified request", async () => {
		await start("A");
		for (const hint of [undefined, "session", " " + id, "00000000-0000-0000-0000-000000000000", {}])
			assert.equal(context(hint).shared, false);
		for (const hint of ["true", 1, false, null]) assert.equal(context(id, hint).shared, false);
		assert.ok(!isPersistentReplayScope(context(undefined).scope));
		await context("session").commit("short");
		await start("B");
		assert.equal(context("session").read(), undefined);
		await start("A");
		assert.equal(context("session").read(), "short");
	});

	it("invalidates another window on clear and drops both disk caches in memory mode", async () => {
		await start("A");
		await context(id).commit("prior");
		await context("local").commit("local");
		const peer = await start("B");
		assert.equal(context(id).read(), "prior");
		assert.ok(peer.copilot.clearModel);
		await peer.copilot.clearModel(identity.modelId);
		await start("A");
		assert.equal(context(id).read(), undefined);
		assert.equal(context("local").read(), "local");
		await context(id).commit("new");
		await start("A", "profile", true);
		assert.equal(context("local").read(), undefined);
		assert.equal(context(id).read(), undefined);
		await context(id).commit("volatile");
		assert.equal(context(id).read(), "volatile");
		for (const dir of [join(root, "A"), join(root, "profile", "copilot-sessions")]) {
			assert.ok(!(await readdir(dir)).some((name) => name.endsWith(".jsonl")));
		}
		await start("B", "profile", true);
		assert.equal(context(id).read(), undefined);
		await start("A");
		assert.equal(context(id).read(), undefined);
	});
});
