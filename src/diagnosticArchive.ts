import { createHash, randomBytes, webcrypto } from "crypto";
import { lstat, readFile, rename, rm, writeFile } from "fs/promises";
import { join } from "path";
import type { SecretStorage } from "vscode";
import { signatureOmissionCounts } from "./replayDiagnostics";
import {
	comparePrefix,
	prunePrefixes,
	safeCacheRequest,
	type PrefixRecord,
	type PrefixInput,
	type PromptCacheObservation,
} from "./anthropic/cacheDiagnostics";
import { withReplayLock } from "./replayFileLock";
import {
	diagnosticContext,
	diagnosticThinking,
	diagnosticTimeout,
	diagnosticTitlePurpose,
	diagnosticTransport,
	type RequestSummary,
} from "./requestDiagnostics";
import type { StreamSnapshot } from "./streamDiagnostics";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 2 * 1024 * 1024;
const IV_BYTES = 12;

// RequestRun already redacts values. Explicitly select scalar fields at each
// level so additional in-memory properties never silently become persistent.
function pick<T, K extends keyof T>(source: T, ...keys: K[]): Pick<T, K> {
	const copy = {} as Pick<T, K>;
	for (const key of keys) {
		const value = source[key];
		if (value !== undefined && !["string", "number", "boolean"].includes(typeof value)) throw new Error();
		copy[key] = value;
	}
	return copy;
}

function stream(s: StreamSnapshot): StreamSnapshot {
	return {
		...pick(s, "events", "readFailed", "bytes", "malformed", "calls", "hasToolCallId", "textBytes", "thoughtBytes"),
		...pick(s, "firstEventMs", "lastEventMs"),
		...pick(s, "finishReason", "terminal", "done", "truncated"),
		...pick(s, "reasoningContent", "reasoningDetails", "encryptedContent", "summary", "thinking"),
		...pick(s, "signature", "firstCallSignature", "signatureElsewhere", "firstOtherSignatureType"),
		usage:
			s.usage &&
			pick(
				s.usage,
				"inputTokens",
				"outputTokens",
				"cachedTokens",
				"cacheWriteTokens",
				"cacheWrite5mTokens",
				"cacheWrite1hTokens",
				"reasoningTokens",
				"ttftMs"
			),
		firstCall: s.firstCall && pick(s.firstCall, "event", "part"),
		firstOtherSignature: s.firstOtherSignature && pick(s.firstOtherSignature, "event", "part"),
		parts: s.parts.map((part) => pick(part, "event", "part", "type", "signature")),
	};
}

function snapshot(r: RequestSummary): RequestSummary {
	const totals = (t: RequestSummary["usage"]["all"]) =>
		pick(t, "requests", "inputTokens", "outputTokens", "missingInput", "missingOutput");
	return {
		...pick(r, "kind", "extensionVersion", "vscodeVersion", "id", "startedAt", "durationMs"),
		...pick(r, "model", "protocol", "outcome", "errorCode", "omittedAttempts", "requestedCacheTtl", "chatCacheMarkers"),
		thinking: r.thinking && diagnosticThinking(r.thinking, r.model),
		context: r.context && diagnosticContext(r.context),
		purpose: diagnosticTitlePurpose(r.purpose),
		cacheRequest: safeCacheRequest(r.cacheRequest),
		attempts: r.attempts.map((a) => ({
			...pick(a, "attempt", "trigger", "startedAt", "durationMs", "headersMs", "httpStatus", "trace"),
			...pick(a, "errorCode", "retryDecision", "outcome"),
			timeout: diagnosticTimeout(a),
			transportDecision: diagnosticTransport(a.transportDecision),
			stream: a.stream && stream(a.stream),
			parsedGemini: a.parsedGemini && pick(a.parsedGemini, "calls", "firstCallSigned", "signatureElsewhere"),
		})),
		replay: r.replay && {
			...pick(r.replay, "coverage", "identified", "signatureOnlyBlocks", "empty"),
			...signatureOmissionCounts(r.replay),
			ordinary: r.replay.ordinary && pick(r.replay.ordinary, "eligible", "included"),
			tools: pick(r.replay.tools, "eligible", "included"),
			signedThinkingBlocks:
				r.replay.signedThinkingBlocks && pick(r.replay.signedThinkingBlocks, "eligible", "included"),
		},
		delivery: {
			...pick(r.delivery, "textBytes", "otherParts", "toolsAttempted", "toolsSubmitted", "uncertain"),
			...pick(r.delivery, "historyToolResults", "firstOutputMs"),
		},
		usage: { all: totals(r.usage.all), failed: totals(r.usage.failed), retries: totals(r.usage.retries) },
	};
}

function eligible(r: RequestSummary) {
	const age = Date.now() - Date.parse(r.startedAt);
	return (r.outcome === "failed" || r.outcome === "incomplete") && age >= 0 && age < RETENTION_MS;
}

async function decrypt<T>(bytes: Buffer, key: webcrypto.CryptoKey): Promise<T[]> {
	const params = { name: "AES-GCM", iv: bytes.subarray(0, IV_BYTES) };
	const cleartext = await webcrypto.subtle.decrypt(params, key, bytes.subarray(IV_BYTES));
	return JSON.parse(Buffer.from(cleartext).toString("utf8"));
}

/** Failure reports and short-lived Messages comparison data use separate files and keys. */
export class DiagnosticArchive {
	private readonly directory: string;
	private readonly file: string;
	private readonly prefixFile: string;
	private readonly secret: string;
	private pending = Promise.resolve();
	private unavailable = false;

	constructor(
		root: string,
		private readonly secrets: Pick<SecretStorage, "get" | "store">,
		private readonly warn: () => void
	) {
		this.directory = join(root, "diagnostics");
		this.file = join(this.directory, "failures-v1.bin");
		// Keep the original filename and SecretStorage key so existing Claude comparisons survive the upgrade.
		this.prefixFile = join(this.directory, "claude-prefixes-v1.bin");
		this.secret = "genstudio.diagnostics.key.v1." + createHash("sha256").update(this.directory).digest("hex");
	}

	async load(): Promise<RequestSummary[]> {
		const failures = await this.update();
		await this.prefixes();
		return failures;
	}

	// A successful request can be a cache miss. Never add such a request to
	// failure history, and never load comparison material into the reports.
	async prefixes(input?: PrefixInput): Promise<PromptCacheObservation | undefined> {
		try {
			return await this.locked(async () => {
				const bytes = await this.read(this.prefixFile);
				if (!bytes && !input) return;
				const key = await this.key(!bytes, this.secret + ".claude-prefixes");
				const previous = bytes ? await decrypt<PrefixRecord>(bytes, key) : [];
				const records = prunePrefixes(previous, Date.now());
				const result = input && comparePrefix(records, input);
				if (input || records.length !== previous.length) await this.write(records, key, this.prefixFile);
				return result;
			}, this.prefixFile);
		} catch {
			// A corrupt or unavailable comparison must never break chat or failure reporting.
			return;
		}
	}

	async add(record: RequestSummary): Promise<void> {
		if (eligible(record)) await this.update(record);
	}

	flush() {
		return this.pending;
	}

	async clearPrefixes() {
		await this.locked(() => rm(this.prefixFile, { force: true }), this.prefixFile);
	}

	async clear(): Promise<void> {
		try {
			await this.locked(async () => {
				await rm(this.file, { force: true });
				await rm(this.prefixFile + ".tmp", { force: true });
				await rm(this.prefixFile, { force: true });
				this.unavailable = false;
			});
		} catch {
			throw new Error("Unable to clear diagnostic archive.");
		}
	}

	// Order calls within one window and read/modify/replace under one lock
	// across windows. Never write back an earlier load or the window history.
	private locked<T>(operation: () => Promise<T>, file = this.file): Promise<T> {
		const job = this.pending.then(() =>
			withReplayLock(this.directory, async () => {
				// The previous writer may have crashed before the atomic rename.
				await rm(file + ".tmp", { force: true });
				return operation();
			})
		);
		this.pending = job.then(
			() => {},
			() => {}
		);
		return job;
	}

	private async update(record?: RequestSummary): Promise<RequestSummary[]> {
		if (this.unavailable) return [];
		try {
			const incoming = record && snapshot(record);
			return await this.locked(async () => {
				const bytes = await this.read();
				if (!bytes && !incoming) return [];
				const key = await this.key(!bytes);
				const previous = bytes ? await decrypt<RequestSummary>(bytes, key) : [];
				const records = (incoming ? [incoming, ...previous] : previous)
					.filter(eligible)
					.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
					.filter((r, index, all) => all.findIndex((other) => other.id === r.id) === index)
					.slice(0, 10);
				if (incoming || records.length !== previous.length) await this.write(records, key);
				return records;
			});
		} catch {
			if (!this.unavailable) {
				this.unavailable = true;
				this.warn();
			}
			return [];
		}
	}

	private async read(file = this.file) {
		try {
			const info = await lstat(file);
			if (!info.isFile() || info.size > MAX_BYTES) throw new Error();
			return await readFile(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
	}

	// The file lock also serializes first-use key creation for this profile.
	// A missing key for an existing file must never silently replace its data.
	private async key(create: boolean, secret = this.secret) {
		let encoded = await this.secrets.get(secret);
		if (encoded === undefined && create) {
			await this.secrets.store(secret, randomBytes(32).toString("base64"));
			encoded = await this.secrets.get(secret);
		}
		const key = Buffer.from(encoded ?? "", "base64");
		if (key.length !== 32 || key.toString("base64") !== encoded) throw new Error();
		return webcrypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
	}

	private async write(records: RequestSummary[] | PrefixRecord[], key: webcrypto.CryptoKey, file = this.file) {
		if (!records.length) return rm(file, { force: true });
		const iv = randomBytes(IV_BYTES);
		const data = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, key, Buffer.from(JSON.stringify(records)));
		const bytes = Buffer.concat([iv, Buffer.from(data)]);
		if (bytes.length > MAX_BYTES) throw new Error();
		const temp = file + ".tmp";
		try {
			await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
			await rename(temp, file);
		} finally {
			await rm(temp, { force: true });
		}
	}
}
