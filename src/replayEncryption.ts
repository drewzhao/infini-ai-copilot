import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "crypto";
import { readdir, readFile, rename, rm, stat, writeFile } from "fs/promises";
import { join } from "path";
import type { SecretStorage } from "vscode";
import { withReplayLock } from "./replayFileLock";
import { configureReplayIdentity, isPersistentReplayScope } from "./replayIdentity";
import {
	isReplayEntry,
	MemoryThinkingReplayStorage,
	type ReplayChange,
	type ReplayRefresh,
	type ThinkingReplayEntry,
	type ThinkingReplayStorage,
} from "./thinkingReplayStore";
import type { ThinkingReplayStoreMode } from "./thinkingMode";

const SECRET_NAME = "infiniai.thinkingReplay.key.v3";
const CACHE_FILE = "thinking-replay-v3.jsonl";
const EPOCH_FILE = "thinking-replay-v3.epoch";
const LEGACY_FILES = ["thinking-replay-v1.json", "thinking-replay-v2.jsonl"];
const IV_BYTES = 12;
const TAG_BYTES = 16;

type Secrets = Pick<SecretStorage, "get" | "store">;
type Warn = (message: string) => void;
type ReplayStorage = ThinkingReplayStorage & {
	readonly mode: ThinkingReplayStoreMode;
	readonly cleanupFailed?: boolean;
};

async function getMasterKey(secrets: Secrets, secretLockRoot: string): Promise<Buffer> {
	let encoded = await secrets.get(SECRET_NAME);
	if (encoded === undefined) {
		// SecretStorage is shared across workspaces. Concurrent first launches
		// must not generate two different keys and strand one window's history.
		encoded = await withReplayLock(secretLockRoot, async () => {
			const existing = await secrets.get(SECRET_NAME);
			if (existing !== undefined) return existing;
			await secrets.store(SECRET_NAME, randomBytes(32).toString("base64"));
			return secrets.get(SECRET_NAME);
		});
	}
	const key = Buffer.from(encoded ?? "", "base64");
	if (key.length !== 32 || key.toString("base64") !== encoded) {
		throw new Error("Invalid replay key");
	}
	return key;
}

/** Legacy files lack account and session bindings. Never import them into the scoped cache. */
async function removeReplayFiles(root: string, includeEncrypted: boolean): Promise<void> {
	// The workspace lock excludes live writers. Remove only our abandoned
	// atomic replacements, never other extensions' temporary files.
	const abandoned = (await readdir(root)).filter((name) =>
		/^thinking-replay-v3\.(?:jsonl|epoch)\.[a-f0-9-]{36}\.tmp$/.test(name)
	);
	const files = includeEncrypted ? [...LEGACY_FILES, CACHE_FILE] : LEGACY_FILES;
	await Promise.all([...files, ...abandoned].map((file) => rm(join(root, file), { force: true })));
}

// Clearing an empty cache must invalidate pending requests in other windows too.
// Retain only random generations and keyed model digests, never credentials,
// model names, conversation identifiers, or reasoning.
interface ReplayEpoch {
	readonly all: string;
	readonly memory: boolean;
	readonly models: Record<string, string>;
}

async function readEpoch(root: string): Promise<ReplayEpoch> {
	try {
		const data = JSON.parse(await readFile(join(root, EPOCH_FILE), "utf8"));
		if (
			typeof data.all !== "string" ||
			typeof data.memory !== "boolean" ||
			!data.models ||
			typeof data.models !== "object" ||
			Array.isArray(data.models) ||
			!Object.entries(data.models).every(([key, value]) => /^[a-f0-9]{64}$/.test(key) && typeof value === "string")
		)
			throw new Error("Invalid replay epoch");
		return data;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { all: "", memory: false, models: {} };
		throw error;
	}
}

function modelDigestKey(root: string, masterKey: Buffer): Buffer {
	return createHmac("sha256", masterKey).update("infiniai/replay/v3/models/").update(root).digest();
}

function modelDigest(key: Buffer, modelId: string): string {
	return createHmac("sha256", key).update(modelId).digest("hex");
}

async function invalidation(
	before: ReplayEpoch | undefined,
	epoch: ReplayEpoch,
	modelKey: () => Promise<Buffer>
): Promise<ReplayRefresh["invalidated"]> {
	if (!before) return;
	if (before.all !== epoch.all || before.memory !== epoch.memory) return () => true;
	if (JSON.stringify(before.models) === JSON.stringify(epoch.models)) return;
	const key = await modelKey();
	return (modelId) => {
		const digest = modelDigest(key, modelId);
		return before.models[digest] !== epoch.models[digest];
	};
}

// Even process-only histories must observe clears from other windows. The
// generation file is atomically replaced. Never load or write a payload here.
async function refreshMemory(root: string, before: ReplayEpoch | undefined, modelKey: () => Promise<Buffer>) {
	let epoch = before;
	try {
		epoch = await readEpoch(root);
		return { epoch, invalidated: await invalidation(before, epoch, modelKey) };
	} catch {
		// Without a readable marker or its key, no local entry is safe to replay.
		return { epoch, invalidated: () => true };
	}
}

async function replaceFile(file: string, data: string): Promise<void> {
	const temp = file + "." + randomUUID() + ".tmp";
	try {
		await writeFile(temp, data, { flag: "wx", mode: 0o600 });
		await rename(temp, file);
	} finally {
		await rm(temp, { force: true });
	}
}

async function clearWorkspace(root: string, memory: boolean): Promise<ReplayEpoch> {
	const epoch = { all: randomUUID(), memory, models: {} };
	await replaceFile(join(root, EPOCH_FILE), JSON.stringify(epoch));
	await removeReplayFiles(root, true);
	return epoch;
}

export async function openReplayStorage(
	root: string,
	mode: ThinkingReplayStoreMode,
	secrets: Secrets,
	warn: Warn,
	secretLockRoot = root,
	setIdentity = configureReplayIdentity
): Promise<ReplayStorage> {
	let cleanupFailed = false;
	try {
		await withReplayLock(root, async () => {
			if (mode === "memory") {
				// Opening a second memory window is not a workspace clear.
				if ((await readEpoch(root).catch(() => undefined))?.memory) await removeReplayFiles(root, true);
				else await clearWorkspace(root, true);
			} else {
				await removeReplayFiles(root, false);
				if ((await readEpoch(root)).memory) await clearWorkspace(root, false);
			}
		});
	} catch {
		cleanupFailed = true;
		warn("Some old thinking replay files could not be removed.");
	}
	if (mode !== "memory") {
		try {
			const key = await getMasterKey(secrets, secretLockRoot);
			setIdentity(root, key);
			return new EncryptedReplayStorage(root, key, warn, cleanupFailed);
		} catch {
			warn("Thinking replay key unavailable. Using memory only until the next reload.");
		}
	}
	setIdentity(root);
	// Memory mode only needs a shared model key for a selective clear. Never
	// consult SecretStorage on startup or on ordinary in-memory reads/writes.
	return new MemoryReplayStorage(root, mode === "memory", cleanupFailed, async () =>
		modelDigestKey(root, await getMasterKey(secrets, secretLockRoot))
	);
}

/** Explicit clear must also work if SecretStorage was unavailable at startup. */
class MemoryReplayStorage extends MemoryThinkingReplayStorage {
	readonly mode = "memory";
	private epoch?: ReplayEpoch;
	constructor(
		private readonly root: string,
		private readonly explicitMemory: boolean,
		public cleanupFailed: boolean,
		private readonly modelKey: () => Promise<Buffer>
	) {
		super();
	}

	async synchronize(operation: (refresh: ReplayRefresh) => ReplayChange | undefined): Promise<void> {
		const { epoch, invalidated } = await refreshMemory(this.root, this.epoch, this.modelKey);
		this.epoch = epoch;
		operation({ invalidated });
	}

	override async clear(): Promise<void> {
		await withReplayLock(this.root, async () => {
			const active = await readEpoch(this.root).catch(() => undefined);
			this.epoch = await clearWorkspace(this.root, active?.memory ?? this.explicitMemory);
		});
		this.cleanupFailed = false;
	}

	async clearModel(modelId: string): Promise<void> {
		// A fallback window cannot safely attribute encrypted records or
		// invalidate another window's pending write, even when the file is empty.
		if (!this.explicitMemory) throw new Error("Encrypted replay cache unavailable.");
		const key = await this.modelKey().catch(() => undefined);
		if (!key) throw new Error("Model-specific replay clear unavailable.");
		const digest = modelDigest(key, modelId);
		await withReplayLock(this.root, async () => {
			const epoch = await readEpoch(this.root);
			if (!epoch.memory || (await fileRevision(join(this.root, CACHE_FILE)))) {
				throw new Error("Encrypted replay cache unavailable.");
			}
			const next = randomUUID();
			epoch.models[digest] = next;
			await replaceFile(join(this.root, EPOCH_FILE), JSON.stringify(epoch));
			if (this.epoch) this.epoch.models[digest] = next;
		});
	}
}

async function fileRevision(path: string): Promise<string> {
	try {
		const info = await stat(path, { bigint: true });
		return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

/** One independently authenticated record per line. Bind the encryption key to the storage root. */
class EncryptedReplayStorage implements ThinkingReplayStorage {
	private readonly file: string;
	private readonly key: Buffer;
	private readonly modelKey: Buffer;
	private epoch?: ReplayEpoch;
	private revision?: string;
	private unavailable = false;
	private missingNewline = false;

	constructor(
		private readonly root: string,
		masterKey: Buffer,
		private readonly warn: Warn,
		public cleanupFailed: boolean
	) {
		this.file = join(root, CACHE_FILE);
		this.key = createHmac("sha256", masterKey).update("infiniai/replay/v3/records/").update(root).digest();
		this.modelKey = modelDigestKey(root, masterKey);
	}

	get mode(): ThinkingReplayStoreMode {
		return this.unavailable ? "memory" : "localEncrypted";
	}

	private seal(entry: ThinkingReplayEntry): string {
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv("aes-256-gcm", this.key, iv);
		const bytes = Buffer.concat([
			iv,
			cipher.update(JSON.stringify(entry), "utf8"),
			cipher.final(),
			cipher.getAuthTag(),
		]);
		return JSON.stringify({ v: 3, data: bytes.toString("base64") });
	}

	private unseal(line: string): ThinkingReplayEntry | undefined {
		try {
			const envelope = JSON.parse(line);
			if (envelope?.v !== 3 || typeof envelope.data !== "string") {
				return undefined;
			}
			const bytes = Buffer.from(envelope.data, "base64");
			if (bytes.length <= IV_BYTES + TAG_BYTES || bytes.toString("base64") !== envelope.data) {
				return undefined;
			}
			const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, IV_BYTES));
			decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
			const cleartext = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
			const entry: unknown = JSON.parse(cleartext.toString("utf8"));
			return isReplayEntry(entry) && isPersistentReplayScope(entry.replayScopeKey) ? entry : undefined;
		} catch {
			// Ignore unauthenticated, corrupt or torn lines without logging their contents.
			return undefined;
		}
	}

	private async readEntries(requireAuthenticated = false): Promise<readonly ThinkingReplayEntry[]> {
		let raw: string;
		try {
			raw = await readFile(this.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			this.missingNewline = false;
			return [];
		}
		this.missingNewline = raw.length > 0 && !raw.endsWith("\n");
		const entries: ThinkingReplayEntry[] = [];
		for (const line of raw.split("\n")) {
			if (!line) {
				continue;
			}
			const entry = this.unseal(line);
			if (entry) {
				entries.push(entry);
			} else if (requireAuthenticated) {
				// Never erase someone else's records on selective clear if this
				// window can no longer decrypt or attribute them.
				throw new Error("Unable to verify the model for an encrypted replay record.");
			}
		}
		return entries;
	}

	async load(): Promise<readonly ThinkingReplayEntry[]> {
		let records: readonly ThinkingReplayEntry[] = [];
		await this.synchronize(({ entries }) => {
			records = entries ?? [];
			return undefined;
		}, true);
		return records;
	}

	save(entries: readonly ThinkingReplayEntry[]): Promise<void> {
		const observed = this.revision;
		return this.synchronize(({ invalidated }) => {
			// Direct snapshots must be based on a current read. The store
			// normally builds its snapshot *inside* synchronize instead.
			if (invalidated || (observed ?? "") !== this.revision) {
				throw new Error("Replay snapshot changed. Reload before saving.");
			}
			return { kind: "save", entries };
		});
	}

	append(entries: readonly ThinkingReplayEntry[]): Promise<void> {
		return this.synchronize(({ invalidated }) => ({
			kind: "append",
			entries: entries.filter((entry) => !invalidated?.(entry.modelId)),
		}));
	}

	async clear(): Promise<void> {
		await withReplayLock(this.root, async () => {
			const memory = await readEpoch(this.root).then(
				(epoch) => epoch.memory,
				() => false
			);
			this.epoch = await clearWorkspace(this.root, memory);
			this.cleanupFailed = false;
			this.revision = undefined;
		});
	}

	async clearModel(modelId: string): Promise<void> {
		await withReplayLock(this.root, async () => {
			const epoch = await readEpoch(this.root);
			// A stale encrypted window may have switched to memory-only mode.
			// Never rewrite leftover ciphertext if that mode switch failed cleanup.
			if (epoch.memory && (await fileRevision(this.file))) throw new Error("Encrypted replay cache unavailable.");
			const records = epoch.memory ? [] : await this.readEntries(true);
			const digest = modelDigest(this.modelKey, modelId);
			const next = randomUUID();
			epoch.models[digest] = next;
			await replaceFile(join(this.root, EPOCH_FILE), JSON.stringify(epoch));
			if (!epoch.memory)
				await this.write({ kind: "save", entries: records.filter((entry) => entry.modelId !== modelId) });
			// Acknowledge only our own clear. Any simultaneous clear of another
			// model by another window must still be noticed on the next request.
			if (this.epoch) this.epoch.models[digest] = next;
			this.revision = undefined;
		});
	}

	/**
	 * Exchange a changed snapshot, check clear generations, and append or
	 * compact under one workspace lock. In a single window the common path
	 * checks file metadata only and appends just the new encrypted records.
	 */
	async synchronize(operation: (refresh: ReplayRefresh) => ReplayChange | undefined, initial = false): Promise<void> {
		if (this.unavailable) {
			const { epoch, invalidated } = await refreshMemory(this.root, this.epoch, async () => this.modelKey);
			this.epoch = epoch;
			operation({ invalidated });
			return;
		}
		let applying = false;
		let applied = false;
		try {
			await withReplayLock(this.root, async () => {
				const before = this.epoch;
				const epoch = await readEpoch(this.root);
				const revision = await fileRevision(this.file);
				const invalidated = await invalidation(before, epoch, async () => this.modelKey);
				const refreshed = initial || epoch.memory || revision !== this.revision || !before || invalidated;
				const entries = epoch.memory ? [] : refreshed ? await this.readEntries() : undefined;
				this.epoch = epoch;
				this.revision = revision;
				this.unavailable = epoch.memory;
				applying = true;
				const delta = operation({ entries, invalidated });
				applying = false;
				applied = true;
				if (delta && !this.unavailable) {
					await this.write(delta);
					this.revision = await fileRevision(this.file);
				}
			});
		} catch (error) {
			if (applying) throw error;
			this.unavailable = true;
			this.warn("Thinking replay storage unavailable. Using memory only until the next reload.");
			if (!applied) operation({ invalidated: () => true });
		}
	}

	private async write({ kind, entries }: ReplayChange): Promise<void> {
		const lines = entries
			.filter((entry) => isPersistentReplayScope(entry.replayScopeKey))
			.map((entry) => this.seal(entry));
		if (kind === "append" && !lines.length) return;
		const data = lines.length ? lines.join("\n") + "\n" : "";
		if (kind === "append") {
			await writeFile(this.file, this.missingNewline ? "\n" + data : data, { flag: "a", mode: 0o600 });
		} else if (data) {
			await replaceFile(this.file, data);
		} else {
			await rm(this.file, { force: true });
		}
		this.missingNewline = false;
	}
}
