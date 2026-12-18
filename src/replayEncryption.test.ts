import assert from "assert/strict";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { openReplayStorage } from "./replayEncryption";
import { configureReplayIdentity, createReplayScope } from "./replayIdentity";
import {
	buildOpenAIAssistantReplayKey,
	MemoryThinkingReplayStorage,
	ThinkingReplayStore,
	type ThinkingReplayEntry,
} from "./thinkingReplayStore";

function fakeSecrets(initial?: string) {
	let value = initial;
	return {
		get: async () => value,
		store: async (_name: string, key: string) => {
			value = key;
		},
	};
}

function entry(conversationId?: string): ThinkingReplayEntry {
	const modelId = "test-model";
	const transport = "openai";
	const profileId = "test-profile";
	return {
		modelId,
		profileId,
		transport,
		replayScopeKey: createReplayScope({
			apiKey: "test-credential",
			endpoint: "https://example.test/v1",
			modelId,
			profileId,
			transport,
			conversationId,
		}),
		callId: "test-call",
		carrier: "reasoning_content",
		reasoningContent: "synthetic-private-reasoning",
		capturedAt: Date.now(),
		byteLength: 27,
	};
}

describe("Encrypted thinking replay storage", () => {
	let root: string, file: string, warnings: string[];
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "replay-encrypted-"));
		file = join(root, "thinking-replay-v3.jsonl");
		warnings = [];
	});
	afterEach(async () => {
		configureReplayIdentity("");
		await rm(root, { recursive: true, force: true });
	});
	const warn = (message: string) => {
		warnings.push(message);
	};

	async function assertOnlyInvalidationMarker(memory: boolean): Promise<void> {
		assert.deepEqual(await readdir(root), ["thinking-replay-v3.epoch"]);
		const epoch = JSON.parse(await readFile(join(root, "thinking-replay-v3.epoch"), "utf8"));
		assert.match(epoch.all, /^[a-f0-9-]{36}$/);
		assert.deepEqual(epoch, { all: epoch.all, memory, models: {} });
	}

	it("persists authenticated, independently randomized records and reloads with the same secret", async () => {
		const secrets = fakeSecrets();
		const storage = await openReplayStorage(root, "localEncrypted", secrets, warn);
		const first = entry("session-A");
		await Promise.all([storage.append([first]), storage.append([first])]);
		const text = await readFile(file, "utf8");
		for (const field of [
			"synthetic-private-reasoning",
			"session-A",
			"test-call",
			"test-credential",
			"test-model",
			first.replayScopeKey!,
		]) {
			assert.ok(!text.includes(field));
		}
		const records = text.trim().split("\n");
		assert.equal(records.length, 2);
		assert.notEqual(records[0], records[1]);
		const reopened = await openReplayStorage(root, "localEncrypted", secrets, warn);
		assert.equal(entry("session-A").replayScopeKey, first.replayScopeKey);
		assert.deepEqual(await reopened.load(), [first, first]);
		await reopened.save([first]);
		assert.deepEqual(await reopened.load(), [first]);
		await reopened.clear();
		await assertOnlyInvalidationMarker(false);
		assert.deepEqual(warnings, []);
	});

	it("separates identical tool calls and ordinary replies after restarting and compacting the store", async () => {
		const secrets = fakeSecrets();
		const reopen = async () => {
			const store = new ThinkingReplayStore();
			await store.initialize(await openReplayStorage(root, "localEncrypted", secrets, warn));
			return store;
		};
		const identity = (conversationId: string) => ({
			modelId: "test-model",
			transport: "openai" as const,
			profileId: "test-profile",
			carrier: "reasoning_content" as const,
			replayScopeKey: entry(conversationId).replayScopeKey,
		});
		const original = await reopen();
		for (const session of ["first", "second"]) {
			const call = original.beginTurn(identity(session));
			original.recordToolCall(call.turnId, "same-call");
			original.appendReasoning(call.turnId, "tool-" + session);
			await original.commit(call.turnId);
			const reply = original.beginTurn({ ...identity(session), captureAssistantMessages: true, historyKey: "history" });
			original.appendAssistantContent(reply.turnId, "same visible reply");
			original.appendReasoning(reply.turnId, "reply-" + session);
			await original.commit(reply.turnId);
		}
		const assistantMessageKey = buildOpenAIAssistantReplayKey("history", {
			role: "assistant",
			content: "same visible reply",
		});
		await reopen(); // Exercise startup compaction.
		const resumed = await reopen();
		for (const session of ["first", "second", "fresh"]) {
			const scope = identity(session);
			assert.equal(
				resumed.lookup({ ...scope, callId: "same-call" })?.reasoningContent,
				session === "fresh" ? undefined : "tool-" + session
			);
			assert.equal(
				resumed.lookupAssistant({ ...scope, assistantMessageKey })?.reasoningContent,
				session === "fresh" ? undefined : "reply-" + session
			);
		}
		await resumed.clear();
		assert.equal((await reopen()).stats().entryCount, 0);
		assert.deepEqual(warnings, []);
	});

	it("rejects tampering, malformed envelopes, plaintext, other keys and copied workspace records", async () => {
		const secrets = fakeSecrets();
		const storage = await openReplayStorage(root, "localEncrypted", secrets, warn);
		const first = entry("one");
		await storage.append([first]);
		const envelope = JSON.parse(await readFile(file, "utf8"));
		const bytes = Buffer.from(envelope.data, "base64");
		bytes[bytes.length - 1] ^= 1;
		const tampered = JSON.stringify({ ...envelope, data: bytes.toString("base64") });
		await appendFile(
			file,
			[tampered, JSON.stringify(first), JSON.stringify({ ...envelope, v: 2 }), "{torn"].join("\n")
		);
		assert.deepEqual(await storage.load(), [first]);
		const next = entry("two");
		await storage.append([next]);
		assert.deepEqual(await storage.load(), [first, next]);
		const other = await openReplayStorage(root, "localEncrypted", fakeSecrets(), warn);
		assert.deepEqual(await other.load(), []);
		const alt = join(root, "workspace-B");
		await mkdir(alt);
		await copyFile(file, join(alt, "thinking-replay-v3.jsonl"));
		const copy = await openReplayStorage(alt, "localEncrypted", secrets, warn);
		assert.deepEqual(await copy.load(), []);
	});

	it("never imports old plaintext files or persists anonymous or process-only scopes", async () => {
		const secrets = fakeSecrets();
		for (const name of ["thinking-replay-v2.jsonl", "thinking-replay-v1.json"]) {
			await writeFile(join(root, name), JSON.stringify(entry("old")));
		}
		const storage = await openReplayStorage(root, "localEncrypted", secrets, warn);
		assert.deepEqual(await storage.load(), []);
		await storage.append([entry(), { ...entry("valid"), replayScopeKey: undefined }]);
		assert.deepEqual(await readdir(root), []);
		await storage.append([entry("valid")]);
		const memory = await openReplayStorage(
			root,
			"memory",
			{ get: async () => assert.fail(), store: async () => assert.fail() },
			warn
		);
		assert.ok(memory instanceof MemoryThinkingReplayStorage);
		await memory.append([entry("one")]);
		await assertOnlyInvalidationMarker(true);
		assert.deepEqual(warnings, []);
	});

	it("falls back to memory with a generic warning on missing or malformed key material", async () => {
		for (const secrets of [
			fakeSecrets("invalid"),
			{
				get: async () => {
					throw new Error("private error text");
				},
				store: async () => {},
			},
			{ get: async () => undefined, store: async () => {} },
		]) {
			const storage = await openReplayStorage(root, "localEncrypted", secrets, warn);
			assert.ok(storage instanceof MemoryThinkingReplayStorage);
			await storage.append([entry("one")]);
			assert.deepEqual(await readdir(root), []);
		}
		assert.equal(warnings.length, 3);
		assert.ok(!warnings.join("").includes("private error text"));
		await writeFile(file, "old ciphertext");
		const fallback = await openReplayStorage(root, "localEncrypted", fakeSecrets("invalid"), warn);
		await fallback.clear();
		await assertOnlyInvalidationMarker(false);
	});

	it("a failed disk write does not fail the turn or retry in plaintext", async () => {
		const storage = await openReplayStorage(root, "localEncrypted", fakeSecrets(), warn);
		assert.equal(storage.mode, "localEncrypted");
		await mkdir(file);
		await storage.append([entry("one")]);
		assert.equal(storage.mode, "memory");
		await rm(file, { recursive: true });
		await storage.append([entry("two")]);
		assert.equal(warnings.length, 1);
		assert.deepEqual(await readdir(root), []);
	});
});
