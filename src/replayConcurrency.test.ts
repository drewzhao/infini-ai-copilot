import assert from "assert/strict";
import { fork } from "child_process";
import { once } from "events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { setTimeout as sleep } from "timers/promises";
import { openReplayStorage } from "./replayEncryption";
import { withReplayLock } from "./replayFileLock";
import { configureReplayIdentity, createReplayScope } from "./replayIdentity";
import {
	MemoryThinkingReplayStorage,
	ThinkingReplayStore,
	type ThinkingReplayStoreOptions,
	type ThinkingReplayEntry,
} from "./thinkingReplayStore";

const secrets = { get: async () => Buffer.alloc(32, 5).toString("base64"), store: async () => assert.fail() };
const file = "thinking-replay-v3.jsonl";

function identity(modelId = "model-a", session = "session", apiKey = "test-key") {
	const spec = {
		modelId,
		transport: "openai" as const,
		profileId: "test-profile",
		carrier: "reasoning_content" as const,
	};
	const replayScopeKey = createReplayScope({
		...spec,
		conversationId: session,
		apiKey,
		endpoint: "https://example.test",
	});
	return { ...spec, replayScopeKey };
}

function pending(store: ThinkingReplayStore, callId: string, text: string, scope = identity()) {
	const turn = store.beginTurn(scope);
	store.recordToolCall(turn.turnId, callId);
	store.appendReasoningText(turn.turnId, text);
	return turn.turnId;
}

function value(store: ThinkingReplayStore, callId: string, scope = identity()) {
	return store.lookup({ ...scope, callId })?.reasoningContent;
}

async function openWindow(root: string, options?: ThinkingReplayStoreOptions) {
	const store = new ThinkingReplayStore(options);
	await store.initialize(await openReplayStorage(root, "localEncrypted", secrets, assert.fail));
	return store;
}

describe("Replay concurrency, deletion and cache management", () => {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "genstudio-concurrent-"));
	});
	afterEach(async () => {
		configureReplayIdentity("");
		await rm(root, { force: true, recursive: true });
	});

	it("counts shared tool payloads once per model and clears only selected records and pending requests", async () => {
		const store = await openWindow(root);
		const other = identity("model-b");
		const turn = pending(store, "first", "abc");
		store.recordToolCall(turn, "second");
		await store.commit(turn);
		const lateA = pending(store, "late", "stale");
		const lateB = pending(store, "late", "def", other);
		assert.deepEqual(store.modelStats(), [
			{ modelId: "model-a", entryCount: 1, pendingCount: 1, totalBytes: 3 },
			{ modelId: "model-b", entryCount: 0, pendingCount: 1, totalBytes: 0 },
		]);
		assert.deepEqual(store.limits(), { maxEntries: 2000, maxTotalBytes: 16 * 1024 * 1024, ttlMs: 604800000 });
		await assert.rejects(store.clearModel(""));
		await store.clearModel("model-a");
		assert.equal(store.stats().pendingCount, 1);
		await Promise.all([store.commit(lateA), store.commit(lateB)]);
		const fresh = await openWindow(root);
		assert.deepEqual(fresh.modelStats(), [{ modelId: "model-b", entryCount: 1, pendingCount: 0, totalBytes: 3 }]);
		assert.equal(value(fresh, "late", other), "def");
		const marker = await readFile(join(root, "thinking-replay-v3.epoch"), "utf8");
		assert.ok(!marker.includes("model-a"));
		assert.ok(!marker.includes("stale"));
	});

	it("rejects old in-flight turns after another window clears a model or the entire workspace", async () => {
		const a = await openWindow(root);
		const b = await openWindow(root);
		const other = identity("model-b");
		await b.commit(pending(b, "old", "secret"));
		const late = pending(b, "late", "stale");
		const keep = pending(b, "keep", "still-valid", other);
		await a.clearModel("model-a");
		await b.commit(late);
		await b.commit(keep);
		assert.equal(value(b, "old"), undefined);
		assert.equal(value(b, "late"), undefined);
		assert.equal(value(b, "keep", other), "still-valid");
		const afterClear = pending(b, "new", "newer");
		await b.commit(afterClear);
		const aTurn = pending(a, "a", "pending");
		const bTurn = pending(b, "b", "pending");
		await a.clear();
		await Promise.all([a.commit(aTurn), b.commit(bTurn)]);
		assert.equal(b.stats().entryCount, 0);
		assert.equal((await openWindow(root)).stats().entryCount, 0);
	});

	it("invalidates a remote pending turn even when the cache was empty, without clearing fresh writes", async () => {
		const a = await openWindow(root);
		const b = await openWindow(root);
		const late = pending(b, "late", "stale");
		await a.clear();
		await a.commit(pending(a, "fresh", "safe"));
		await b.commit(late);
		assert.equal(value(b, "fresh"), "safe");
		assert.equal(value(b, "late"), undefined);
		await b.commit(pending(b, "next", "valid"));
		await a.prune();
		assert.equal(value(a, "next"), "valid");
	});

	it("shares only clear generations between memory windows and preserves unrelated models", async () => {
		let keyReads = 0;
		const shared = {
			...secrets,
			get: async () => {
				keyReads++;
				return secrets.get();
			},
		};
		const a = new ThinkingReplayStore();
		await a.initialize(await openReplayStorage(root, "memory", shared, assert.fail));
		const scope = identity();
		await a.commit(pending(a, "existing", "private-payload", scope));
		const b = new ThinkingReplayStore();
		await b.initialize(await openReplayStorage(root, "memory", shared, assert.fail));
		await a.prune();
		assert.equal(value(a, "existing", scope), "private-payload");
		assert.equal(b.stats().entryCount, 0);
		const other = identity("model-b");
		const late = pending(a, "late", "stale", scope);
		const keep = pending(a, "keep", "valid", other);
		assert.equal(keyReads, 0);
		await b.clearModel("model-a");
		await a.commit(late);
		await a.commit(keep);
		assert.equal(value(a, "existing", scope), undefined);
		assert.equal(value(a, "late", scope), undefined);
		assert.equal(value(a, "keep", other), "valid");
		const marker = await readFile(join(root, "thinking-replay-v3.epoch"), "utf8");
		for (const sensitive of ["model-a", "model-b", "private-payload", "valid", "stale", "session", "test-key"]) {
			assert.ok(!marker.includes(sensitive));
		}
		const another = pending(a, "later", "discard", other);
		await b.clear();
		await a.commit(another);
		assert.deepEqual(a.modelStats(), []);
		await a.commit(pending(a, "fresh", "safe", scope));
		assert.equal(value(a, "fresh", scope), "safe");
		assert.deepEqual(await readdir(root), ["thinking-replay-v3.epoch"]);
	});

	it("rejects a selective clear without keys before the encrypted window's first write", async () => {
		const a = await openWindow(root);
		const first = pending(a, "first", "private");
		const fallback = new ThinkingReplayStore();
		const unavailable = { get: async () => "bad", store: async () => assert.fail() };
		await fallback.initialize(await openReplayStorage(root, "localEncrypted", unavailable, () => {}));
		await assert.rejects(fallback.clearModel("model-a"), /unavailable/);
		await fallback.clear();
		await a.commit(first);
		assert.equal(a.stats().entryCount, 0);
		await fallback.commit(pending(fallback, "previous", "private"));
		const stale = pending(fallback, "stale", "private");
		await a.clear();
		await fallback.commit(stale);
		assert.deepEqual(fallback.modelStats(), []);
		assert.deepEqual(await readdir(root), ["thinking-replay-v3.epoch"]);
		const memory = new ThinkingReplayStore();
		await memory.initialize(await openReplayStorage(root, "memory", unavailable, assert.fail));
		await assert.rejects(memory.clearModel("model-a"), /unavailable/);
	});

	it("switching to memory prevents another window's pending writes from reviving encrypted records", async () => {
		const a = await openWindow(root);
		await a.commit(pending(a, "old", "saved"));
		const late = pending(a, "late", "pending");
		const memory = await openReplayStorage(root, "memory", secrets, assert.fail);
		await a.commit(late);
		assert.equal(a.stats().entryCount, 0);
		await a.commit(pending(a, "memory", "process-only"));
		assert.equal(value(a, "memory"), "process-only");
		const inMemory = pending(a, "later", "process-only");
		await memory.clear();
		await a.commit(inMemory);
		assert.deepEqual(a.modelStats(), []);
		assert.equal(memory.mode, "memory");
		assert.ok(!(await readdir(root)).includes(file));
		assert.equal((await openWindow(root)).stats().entryCount, 0);
	});

	it("never rewrites residual ciphertext from a stale encrypted window after a memory switch", async () => {
		const original = await openWindow(root);
		await original.commit(pending(original, "private", "payload", identity("other-model")));
		const ciphertext = await readFile(join(root, file), "utf8");
		const memory = await openReplayStorage(root, "memory", secrets, assert.fail);
		await original.prune();
		await writeFile(join(root, file), ciphertext);
		await assert.rejects(original.clearModel("model-a"), /unavailable/);
		assert.equal(await readFile(join(root, file), "utf8"), ciphertext);
		await memory.clear();
		assert.deepEqual(await readdir(root), ["thinking-replay-v3.epoch"]);
	});

	it("bounds duplicate encrypted payloads across windows even when the live map fits", async () => {
		const payload = "界".repeat(4096);
		const maxTotalBytes = Buffer.byteLength(payload) * 2 + 4;
		const windows = [await openWindow(root, { maxTotalBytes }), await openWindow(root, { maxTotalBytes })];
		await windows[0].commit(pending(windows[0], "unrelated", "keep"));
		for (let i = 0; i < 24; i++) {
			const store = windows[i % 2];
			await store.commit(pending(store, "repeat", payload));
			assert.equal(store.stats().totalBytes, Buffer.byteLength(payload) + 4);
			const lines = (await readFile(join(root, file), "utf8")).trim().split("\n");
			assert.ok(lines.length <= 3, "more than two repeated payloads and the unrelated record");
		}
		const resumed = await openWindow(root, { maxTotalBytes });
		assert.equal(value(resumed, "repeat"), payload);
		assert.equal(value(resumed, "unrelated"), "keep");
	});

	it("charges repeated in-memory journal records to the byte budget before the append-count threshold", async () => {
		let journal: readonly ThinkingReplayEntry[] = [];
		const store = new ThinkingReplayStore({ maxTotalBytes: 8 });
		await store.initialize({
			load: async () => journal,
			save: async (entries) => {
				journal = entries;
			},
			append: async (entries) => {
				journal = [...journal, ...entries];
			},
			clear: async () => {
				journal = [];
			},
		});
		for (let i = 0; i < 64; i++) {
			await store.commit(pending(store, "same", "same"));
			assert.equal(store.stats().entryCount, 1);
			assert.equal(store.stats().totalBytes, 4);
			assert.ok(journal.length <= 2);
		}
		await store.clear();
		await store.commit(pending(store, "fresh", "12345678"));
		assert.equal(journal.length, 1);
		assert.equal(value(store, "fresh"), "12345678");
	});

	it("keeps overlapping writes during compaction and flags divergent payloads for the same call", async () => {
		const [a, b] = await Promise.all([openWindow(root), openWindow(root)]);
		const first = pending(a, "one", "alpha");
		const second = pending(b, "two", "beta");
		await Promise.all([a.commit(first), b.commit(second), b.prune(Date.now(), true), a.prune(Date.now(), true)]);
		await Promise.all([a.commit(pending(a, "duplicate", "first")), b.commit(pending(b, "duplicate", "other"))]);
		const reopened = await openWindow(root);
		assert.equal(value(reopened, "one"), "alpha");
		assert.equal(value(reopened, "two"), "beta");
		assert.equal(value(reopened, "duplicate"), undefined);
		assert.equal(reopened.lookup({ ...identity(), callId: "duplicate" })?.conflictingReplayPayload, true);
	});

	it("never aliases parallel sessions or background title generation after credential and session changes", async () => {
		const store = await openWindow(root);
		const scopes = [identity(), identity("model-a", "next"), identity("model-a", "session", "rotated-key")];
		const background = {
			...identity(),
			replayScopeKey: createReplayScope({ ...identity(), apiKey: "test-key", endpoint: "https://example.test" }),
		};
		await Promise.all(
			[...scopes, background].map((scope, n) => store.commit(pending(store, "same-tool", "private-" + n, scope)))
		);
		const reopened = await openWindow(root);
		for (const [n, scope] of scopes.entries()) assert.equal(value(reopened, "same-tool", scope), "private-" + n);
		assert.equal(value(reopened, "same-tool", background), undefined);
	});

	it("never resurrects expired or size-evicted records after a stale window compacts", async () => {
		let now = 0;
		const options = { maxTotalBytes: 4, maxEntries: 2, ttlMs: 10, now: () => now };
		const a = await openWindow(root, options);
		const b = await openWindow(root, options);
		await a.commit(pending(a, "first", "abc"));
		now++;
		await b.commit(pending(b, "second", "xyz"));
		await a.prune(now, true);
		assert.equal(value(a, "first"), undefined);
		assert.equal(value(a, "second"), "xyz");
		now += 11;
		await b.prune();
		await a.prune(now, true);
		assert.deepEqual((await openWindow(root, options)).modelStats(), []);
	});

	it("does not strand a workspace with the wrong key on concurrent first launch", async () => {
		let writes = 0;
		let secret: string | undefined;
		const shared = {
			get: async () => secret,
			store: async (_: string, value: string) => {
				writes++;
				await sleep(20);
				secret = value;
			},
		};
		await Promise.all(
			["one", "two"].map((name) => openReplayStorage(join(root, name), "localEncrypted", shared, assert.fail, root))
		);
		assert.equal(writes, 1);
	});

	it("serializes clear behind an already dispatched write and invalidates canceled and replaced requests", async () => {
		let persisted: readonly ThinkingReplayEntry[] = [];
		let resume!: () => void, entered!: () => void;
		const blocked = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const store = new ThinkingReplayStore();
		await store.initialize({
			load: async () => persisted,
			append: async (entries) => {
				entered();
				await blocked;
				persisted = entries;
			},
			save: async (entries) => {
				persisted = entries;
			},
			clear: async () => {
				persisted = [];
			},
		});
		const write = store.commit(pending(store, "first", "secret"));
		await started;
		const clearing = store.clear();
		resume();
		await Promise.all([write, clearing]);
		assert.deepEqual(persisted, []);
		const late = pending(store, "second", "secret");
		await store.initialize(new MemoryThinkingReplayStorage());
		await store.commit(late);
		assert.equal(store.stats().entryCount, 0);
	});

	it("invalidates a stale load while a replacement storage is initializing", async () => {
		const store = new ThinkingReplayStore();
		let resume!: () => void;
		const blocked = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const old = store.initialize({
			load: async () => {
				await blocked;
				return [{ modelId: "model-a", callId: "old", reasoningContent: "old", capturedAt: Date.now(), byteLength: 3 }];
			},
			save: async () => assert.fail(),
			append: async () => assert.fail(),
			clear: async () => assert.fail(),
		});
		await Promise.resolve();
		const next = store.initialize(new MemoryThinkingReplayStorage());
		resume();
		await Promise.all([old, next]);
		assert.deepEqual(store.modelStats(), []);
	});

	it("can clear inaccessible data but never reports a successful partial deletion without its key", async () => {
		const a = await openWindow(root);
		await a.commit(pending(a, "private", "synthetic"));
		const b = new ThinkingReplayStore();
		await b.initialize(
			await openReplayStorage(
				root,
				"localEncrypted",
				{ get: async () => "bad", store: async () => assert.fail() },
				() => {}
			)
		);
		await assert.rejects(b.clearModel("model-a"), /unavailable/);
		await b.clear();
		await a.prune();
		assert.equal(a.stats().entryCount, 0);
	});

	it("rejects a stale full-file snapshot rather than overwriting a newer window's commit", async () => {
		const a = await openWindow(root);
		await a.commit(pending(a, "first", "original"));
		const b = await openReplayStorage(root, "localEncrypted", secrets, assert.fail);
		const snapshot = await b.load();
		await a.commit(pending(a, "second", "new"));
		await assert.rejects(b.save(snapshot), /changed/);
		assert.equal(value(await openWindow(root), "second"), "new");
		await b.load();
		await a.clear();
		await assert.rejects(b.save(snapshot), /changed/);
		assert.equal((await openWindow(root)).stats().entryCount, 0);
	});

	it("does not drop another model's unreadable encrypted entries during a selective clear", async () => {
		const a = await openWindow(root);
		await a.commit(pending(a, "other", "private", identity("model-b")));
		const b = new ThinkingReplayStore();
		const wrong = { get: async () => Buffer.alloc(32, 1).toString("base64"), store: async () => assert.fail() };
		await b.initialize(await openReplayStorage(root, "localEncrypted", wrong, assert.fail));
		await assert.rejects(b.clearModel("model-a"), /verify the model/);
		assert.equal(value(await openWindow(root), "other", identity("model-b")), "private");
	});

	it("removes abandoned atomic replay replacements without touching unrelated files", async () => {
		const a = await openWindow(root);
		const suffix = ".00000000-0000-4000-a000-000000000000.tmp";
		await writeFile(join(root, file + suffix), "old ciphertext");
		await writeFile(join(root, "other" + suffix), "other app");
		await a.clear();
		assert.deepEqual((await readdir(root)).sort(), ["other" + suffix, "thinking-replay-v3.epoch"]);
	});

	it("does not log corrupt invalidation markers or restore stale in-memory data after a failed refresh", async () => {
		const warnings: string[] = [];
		const store = new ThinkingReplayStore();
		const storage = await openReplayStorage(root, "localEncrypted", secrets, (message) => warnings.push(message));
		await store.initialize(storage);
		await store.commit(pending(store, "private", "secret"));
		await writeFile(join(root, "thinking-replay-v3.epoch"), "{malformed-private-identifier");
		await store.prune();
		assert.equal(storage.mode, "memory");
		assert.equal(store.stats().entryCount, 0);
		assert.equal(warnings.length, 1);
		assert.ok(!warnings[0].includes("private-identifier"));
		await store.clear();
	});

	it("recovers an abandoned workspace lock and does not leave temporary files", async () => {
		const lock = join(root, ".thinking-replay.lock");
		await mkdir(lock);
		const child = fork(require.resolve("./replayFileLock"), [], { stdio: "ignore" });
		await once(child, "exit");
		await writeFile(join(lock, child.pid + "-00000000-0000-4000-a000-000000000000"), "");
		await withReplayLock(root, async () => {});
		assert.deepEqual(await readdir(root), []);
	});
});
