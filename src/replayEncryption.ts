import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "crypto";
import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { join } from "path";
import type { SecretStorage } from "vscode";
import { configureReplayIdentity, isPersistentReplayScope } from "./replayIdentity";
import {
	isReplayEntry,
	MemoryThinkingReplayStorage,
	type ThinkingReplayEntry,
	type ThinkingReplayStorage,
} from "./thinkingReplayStore";
import type { ThinkingReplayStoreMode } from "./thinkingMode";

const SECRET_NAME = "infiniai.thinkingReplay.key.v3";
const CACHE_FILE = "thinking-replay-v3.jsonl";
const LEGACY_FILES = ["thinking-replay-v1.json", "thinking-replay-v2.jsonl"];
const IV_BYTES = 12;
const TAG_BYTES = 16;

type Secrets = Pick<SecretStorage, "get" | "store">;
type Warn = (message: string) => void;
type ReplayStorage = ThinkingReplayStorage & { readonly mode: ThinkingReplayStoreMode };

async function getMasterKey(secrets: Secrets): Promise<Buffer> {
	let encoded = await secrets.get(SECRET_NAME);
	if (encoded === undefined) {
		await secrets.store(SECRET_NAME, randomBytes(32).toString("base64"));
		encoded = await secrets.get(SECRET_NAME);
	}
	const key = Buffer.from(encoded ?? "", "base64");
	if (key.length !== 32 || key.toString("base64") !== encoded) {
		throw new Error("Invalid replay key");
	}
	return key;
}

/** Legacy files lack account and session bindings. Never import them into the scoped cache. */
async function removeReplayFiles(root: string, includeEncrypted: boolean): Promise<void> {
	const files = includeEncrypted ? [...LEGACY_FILES, CACHE_FILE] : LEGACY_FILES;
	await Promise.all(files.map((file) => rm(join(root, file), { force: true })));
}

export async function openReplayStorage(
	root: string,
	mode: ThinkingReplayStoreMode,
	secrets: Secrets,
	warn: Warn
): Promise<ReplayStorage> {
	try {
		await removeReplayFiles(root, mode === "memory");
	} catch {
		warn("Some old thinking replay files could not be removed.");
	}
	if (mode !== "memory") {
		try {
			const key = await getMasterKey(secrets);
			configureReplayIdentity(root, key);
			return new EncryptedReplayStorage(root, key, warn);
		} catch {
			warn("Thinking replay key unavailable. Using memory only until the next reload.");
		}
	}
	configureReplayIdentity(root);
	return new MemoryReplayStorage(root);
}

/** Explicit clear must also work if SecretStorage was unavailable at startup. */
class MemoryReplayStorage extends MemoryThinkingReplayStorage {
	readonly mode = "memory";
	constructor(private readonly root: string) {
		super();
	}
	override async clear(): Promise<void> {
		await removeReplayFiles(this.root, true);
	}
}

/** One independently authenticated record per line. Bind the encryption key to the storage root. */
class EncryptedReplayStorage implements ThinkingReplayStorage {
	private readonly file: string;
	private readonly key: Buffer;
	private writes = Promise.resolve();
	private unavailable = false;
	private missingNewline = false;

	constructor(
		private readonly root: string,
		masterKey: Buffer,
		private readonly warn: Warn
	) {
		this.file = join(root, CACHE_FILE);
		this.key = createHmac("sha256", masterKey).update("infiniai/replay/v3/records/").update(root).digest();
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

	async load(): Promise<readonly ThinkingReplayEntry[]> {
		let raw: string;
		try {
			raw = await readFile(this.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				this.disableWrites();
			}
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
			}
		}
		return entries;
	}

	save(entries: readonly ThinkingReplayEntry[]): Promise<void> {
		return this.write(entries, false);
	}

	append(entries: readonly ThinkingReplayEntry[]): Promise<void> {
		return this.write(entries, true);
	}

	async clear(): Promise<void> {
		await this.writes;
		await removeReplayFiles(this.root, true);
	}

	private disableWrites(): void {
		this.unavailable = true;
		this.warn("Thinking replay storage unavailable. Using memory only until the next reload.");
	}

	private write(entries: readonly ThinkingReplayEntry[], append: boolean): Promise<void> {
		this.writes = this.writes
			.then(async () => {
				if (this.unavailable) {
					return;
				}
				const lines = entries
					.filter((entry) => isPersistentReplayScope(entry.replayScopeKey))
					.map((entry) => this.seal(entry));
				if (append && lines.length === 0) {
					return;
				}
				const data = lines.length ? lines.join("\n") + "\n" : "";
				await mkdir(this.root, { recursive: true, mode: 0o700 });
				if (append) {
					await writeFile(this.file, this.missingNewline ? "\n" + data : data, { flag: "a", mode: 0o600 });
					this.missingNewline = false;
					return;
				}
				const temp = this.file + "." + randomUUID() + ".tmp";
				try {
					await writeFile(temp, data, { flag: "wx", mode: 0o600 });
					await rename(temp, this.file);
					this.missingNewline = false;
				} finally {
					await rm(temp, { force: true });
				}
			})
			.catch(() => this.disableWrites());
		return this.writes;
	}
}
