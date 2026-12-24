import { randomUUID } from "crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { dirname } from "path";

import { isStoredAnthropicThinkingBlock, type StoredAnthropicThinkingBlock } from "./anthropicReplay";
import { isCompactionBinding, type CompactionBinding } from "./copilotCompaction";
import { isPersistentReplayScope } from "./replayIdentity";
import {
	type ReplayPrefix,
	buildOpenAIAssistantReplayKey,
	toolAssistantTextKey,
	toolReplayKeys,
	relocatedToolGroupKey,
} from "./replayFingerprint";
export { buildOpenAIReplayHistoryKey, buildOpenAIAssistantReplayKey } from "./replayFingerprint";
import type { ReplayCarrier } from "./reasoningDialect";
import type { ModelTransport } from "./types";

export type StoredReplayCarrier = Exclude<ReplayCarrier, "none" | "unknown">;

export interface ThinkingReplayEntry {
	readonly replayScopeKey?: string;
	readonly modelId: string;
	readonly callId?: string;
	/**
	 * All tool-call ids of one assistant turn sharing this payload. Parallel
	 * tool calls used to be stored as one duplicated entry per call id; the
	 * shared form stores (and counts) the payload once. `callId` remains for
	 * entries persisted by older versions.
	 */
	readonly callIds?: readonly string[];
	/** Original group size when a later turn superseded some call IDs. */
	readonly originalToolGroupSize?: number;
	/** Digest of visible assistant text accompanying this tool group, including an empty turn. */
	readonly toolAssistantTextKey?: string;
	readonly relocatedToolGroupKey?: string;
	readonly assistantMessageKey?: string;
	readonly compaction?: CompactionBinding;
	readonly continuation?: CompactionBinding;
	readonly relocatedAssistantKey?: string;
	readonly profileId?: string;
	readonly transport?: ModelTransport;
	readonly carrier?: StoredReplayCarrier;
	readonly reasoningContent?: string;
	readonly reasoningDetails?: readonly unknown[];
	readonly reasoningSignature?: string;
	readonly anthropicBlocks?: readonly StoredAnthropicThinkingBlock[];
	readonly redactedThinkingData?: string;
	readonly observedWithoutReplayPayload?: boolean;
	readonly conflictingReplayPayload?: boolean;
	readonly capturedAt: number;
	readonly byteLength: number;
}

export interface PendingThinkingTurn {
	readonly turnId: string;
	readonly modelId: string;
}

export interface BeginThinkingReplayTurnInput {
	readonly toolHistoryKey?: string;
	readonly relocatedToolHistoryKey?: string;
	readonly replayScopeKey?: string;
	readonly modelId: string;
	readonly profileId: string;
	readonly transport: ModelTransport;
	readonly carrier: StoredReplayCarrier;
	readonly historyKey?: string;
	readonly continuation?: CompactionBinding;
	readonly bindCompaction?: (summary: string) => CompactionBinding | undefined;
	readonly relocatedHistoryKey?: string;
	readonly captureAssistantMessages?: boolean;
	readonly allowsMissingReplayPayload?: boolean;
}

export interface ThinkingReplayLookupInput {
	readonly replayScopeKey?: string;
	readonly modelId: string;
	readonly callId: string;
	readonly profileId: string;
	readonly carrier: StoredReplayCarrier;
}

export interface AssistantThinkingReplayLookupInput {
	/** Candidate history must never teach the store a new relocation. */
	readonly readOnly?: boolean;
	readonly replayScopeKey?: string;
	readonly modelId: string;
	readonly assistantMessageKey: string;
	readonly relocatedAssistantKey?: string;
	readonly profileId: string;
	readonly carrier: StoredReplayCarrier;
}

export interface ThinkingReplayStats {
	readonly entryCount: number;
	readonly totalBytes: number;
	readonly pendingCount: number;
}

export interface ReplayRefresh {
	/** A changed on-disk snapshot. Leave process-only entries in memory. */
	readonly entries?: readonly ThinkingReplayEntry[];
	/** A different window cleared these models after our last request. */
	readonly invalidated?: (modelId: string) => boolean;
}

export interface ReplayChange {
	readonly kind: "save" | "append";
	readonly entries: readonly ThinkingReplayEntry[];
}

export interface ThinkingReplayStorage {
	/** Refresh and update under one cross-window lock to avoid lost writes. */
	synchronize?(operation: (refresh: ReplayRefresh) => ReplayChange | undefined, initial?: boolean): Promise<void>;
	clearModel?(modelId: string): Promise<void>;
	load(): Promise<readonly ThinkingReplayEntry[]>;
	save(entries: readonly ThinkingReplayEntry[]): Promise<void>;
	/** Persist newly committed entries without rewriting the whole store. */
	append(entries: readonly ThinkingReplayEntry[]): Promise<void>;
	clear(): Promise<void>;
}

export interface ThinkingReplayStoreOptions {
	readonly maxEntries?: number;
	readonly maxTotalBytes?: number;
	readonly maxPendingTurnBytes?: number;
	readonly ttlMs?: number;
	readonly now?: () => number;
}

interface PendingTurn {
	readonly toolHistoryKey?: string;
	readonly relocatedToolHistoryKey?: string;
	readonly replayScopeKey?: string;
	readonly modelId: string;
	readonly profileId: string;
	readonly transport: ModelTransport;
	readonly carrier: StoredReplayCarrier;
	readonly callIds: Map<string, string | undefined>;
	readonly chunks: string[];
	readonly detailChunks: unknown[];
	readonly signatureChunks: string[];
	readonly anthropicBlocks: StoredAnthropicThinkingBlock[];
	readonly redactedThinkingChunks: string[];
	readonly assistantContentChunks: string[];
	readonly historyKey?: string;
	readonly continuation?: CompactionBinding;
	readonly bindCompaction?: (summary: string) => CompactionBinding | undefined;
	readonly relocatedHistoryKey?: string;
	readonly captureAssistantMessages: boolean;
	readonly allowsMissingReplayPayload: boolean;
	observedWithoutReplayPayload: boolean;
	byteLength: number;
	invalid: boolean;
}

const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_PENDING_TURN_BYTES = 512 * 1024;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Full-rewrite compaction after this many appended lines since the last save. */
const COMPACTION_APPEND_THRESHOLD = 1024;

function callReplayKey(modelId: string, callId: string, scope?: string): string {
	return JSON.stringify(["call", scope, modelId, callId]);
}

function assistantReplayKey(modelId: string, assistantMessageKey: string, scope?: string): string {
	return JSON.stringify(["assistant", scope, modelId, assistantMessageKey]);
}

function byteLength(input: string): number {
	return Buffer.byteLength(input, "utf8");
}

export function isStoredReplayCarrier(value: ReplayCarrier): value is StoredReplayCarrier {
	return (
		value === "responses_output" ||
		value === "vertex_parts" ||
		value === "reasoning_content" ||
		value === "reasoning_details" ||
		value === "think_tag_content" ||
		value === "anthropic_thinking_block"
	);
}

export function isReplayEntry(value: unknown): value is ThinkingReplayEntry {
	const v = value as Partial<ThinkingReplayEntry> | undefined;
	return (
		!!v &&
		typeof v.modelId === "string" &&
		(v.replayScopeKey === undefined || typeof v.replayScopeKey === "string") &&
		(v.relocatedAssistantKey === undefined || typeof v.relocatedAssistantKey === "string") &&
		(v.anthropicBlocks === undefined ||
			(Array.isArray(v.anthropicBlocks) &&
				v.anthropicBlocks.length > 0 &&
				v.anthropicBlocks.every(isStoredAnthropicThinkingBlock))) &&
		(v.callId === undefined || typeof v.callId === "string") &&
		(v.toolAssistantTextKey === undefined ||
			(typeof v.toolAssistantTextKey === "string" && /^[0-9a-f]{64}$/.test(v.toolAssistantTextKey))) &&
		(v.callIds === undefined ||
			(Array.isArray(v.callIds) &&
				v.callIds.length > 0 &&
				v.callIds.every((callId) => typeof callId === "string" && callId.length > 0))) &&
		(v.relocatedToolGroupKey === undefined ||
			(v.callIds !== undefined &&
				v.toolAssistantTextKey !== undefined &&
				typeof v.relocatedToolGroupKey === "string" &&
				/^[0-9a-f]{64}$/.test(v.relocatedToolGroupKey))) &&
		(v.originalToolGroupSize === undefined ||
			(v.callIds !== undefined &&
				Number.isSafeInteger(v.originalToolGroupSize) &&
				v.originalToolGroupSize >= v.callIds.length)) &&
		(v.assistantMessageKey === undefined || typeof v.assistantMessageKey === "string") &&
		(v.continuation === undefined || isCompactionBinding(v.continuation)) &&
		(v.compaction === undefined || (v.assistantMessageKey !== undefined && isCompactionBinding(v.compaction))) &&
		(v.profileId === undefined || typeof v.profileId === "string") &&
		(v.transport === undefined ||
			v.transport === "responses" ||
			v.transport === "openai" ||
			v.transport === "anthropic" ||
			v.transport === "vertex") &&
		(v.carrier === undefined || isStoredReplayCarrier(v.carrier)) &&
		(v.reasoningContent === undefined || typeof v.reasoningContent === "string") &&
		(v.reasoningDetails === undefined || Array.isArray(v.reasoningDetails)) &&
		(v.reasoningSignature === undefined || typeof v.reasoningSignature === "string") &&
		(v.redactedThinkingData === undefined || typeof v.redactedThinkingData === "string") &&
		(v.observedWithoutReplayPayload === undefined || v.observedWithoutReplayPayload === true) &&
		(v.conflictingReplayPayload === undefined || v.conflictingReplayPayload === true) &&
		typeof v.capturedAt === "number" &&
		typeof v.byteLength === "number" &&
		v.modelId.length > 0 &&
		((typeof v.callId === "string" && v.callId.length > 0) ||
			(Array.isArray(v.callIds) && v.callIds.length > 0) ||
			(typeof v.assistantMessageKey === "string" && v.assistantMessageKey.length > 0)) &&
		v.byteLength >= 0 &&
		(typeof v.reasoningContent === "string" ||
			Array.isArray(v.reasoningDetails) ||
			!!v.anthropicBlocks?.length ||
			typeof v.redactedThinkingData === "string" ||
			v.observedWithoutReplayPayload === true ||
			v.conflictingReplayPayload === true)
	);
}

function normalizeReplayEntry(entry: ThinkingReplayEntry): ThinkingReplayEntry {
	const carrier = entry.carrier ?? "reasoning_content";
	return {
		...entry,
		profileId: entry.profileId ?? "legacy-reasoning-content",
		transport: entry.transport ?? "openai",
		carrier,
	};
}

function replayPayloadIdentity(entry: ThinkingReplayEntry): string {
	return JSON.stringify({
		reasoningContent: entry.reasoningContent,
		reasoningDetails: entry.reasoningDetails,
		reasoningSignature: entry.reasoningSignature,
		anthropicBlocks: entry.anthropicBlocks,
		redactedThinkingData: entry.redactedThinkingData,
		observedWithoutReplayPayload: entry.observedWithoutReplayPayload === true,
		conflictingReplayPayload: entry.conflictingReplayPayload === true,
	});
}

export class MemoryThinkingReplayStorage implements ThinkingReplayStorage {
	async load(): Promise<readonly ThinkingReplayEntry[]> {
		return [];
	}

	async save(_entries: readonly ThinkingReplayEntry[]): Promise<void> {
		// Intentionally no-op: this backend keeps replay state process-local.
	}

	async append(_entries: readonly ThinkingReplayEntry[]): Promise<void> {
		// Intentionally no-op.
	}

	async clear(): Promise<void> {
		// Intentionally no-op.
	}
}

export class LocalPlaintextThinkingReplayStorage implements ThinkingReplayStorage {
	constructor(private readonly storageFile: string | { fsPath?: string; path?: string }) {}

	async load(): Promise<readonly ThinkingReplayEntry[]> {
		try {
			const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as { entries?: unknown };
			return Array.isArray(parsed.entries) ? parsed.entries.filter(isReplayEntry) : [];
		} catch {
			return [];
		}
	}

	async save(entries: readonly ThinkingReplayEntry[]): Promise<void> {
		await mkdir(dirname(this.filePath), { recursive: true });
		const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
		const payload = JSON.stringify({ version: 2, entries }, null, "\t");
		await writeFile(tempPath, payload, "utf8");
		await rename(tempPath, this.filePath);
	}

	async clear(): Promise<void> {
		await rm(this.filePath, { force: true });
	}

	async append(entries: readonly ThinkingReplayEntry[]): Promise<void> {
		// Legacy single-JSON backend: appends degrade to a full read-merge-write.
		const existing = await this.load();
		await this.save([...existing, ...entries]);
	}

	private get filePath(): string {
		if (typeof this.storageFile === "string") {
			return this.storageFile;
		}
		return this.storageFile.fsPath ?? this.storageFile.path ?? "";
	}
}

/**
 * Append-friendly JSONL backend: one entry per line, committed turns are
 * appended in O(turn) instead of rewriting the whole store, and `save()`
 * performs an atomic temp+rename compaction. On load, later lines win for a
 * given key (the in-memory map applies them in order) and a torn trailing
 * line from a crash is ignored. When the JSONL file does not exist yet, a
 * legacy v1 single-JSON file is migrated once and then removed.
 */
export class LocalJsonlThinkingReplayStorage implements ThinkingReplayStorage {
	constructor(
		private readonly storageFile: string | { fsPath?: string; path?: string },
		private readonly options: { readonly legacyJsonFile?: string } = {}
	) {}

	async load(): Promise<readonly ThinkingReplayEntry[]> {
		let raw: string | undefined;
		try {
			raw = await readFile(this.filePath, "utf8");
		} catch {
			raw = undefined;
		}
		if (raw === undefined) {
			return this.migrateLegacyJson();
		}
		const entries: ThinkingReplayEntry[] = [];
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) {
				continue;
			}
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				if (isReplayEntry(parsed)) {
					entries.push(parsed);
				}
			} catch {
				// Torn or corrupt line (e.g. crash mid-append): skip it.
			}
		}
		return entries;
	}

	async save(entries: readonly ThinkingReplayEntry[]): Promise<void> {
		await mkdir(dirname(this.filePath), { recursive: true });
		const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
		const payload = entries.map((entry) => JSON.stringify(entry)).join("\n");
		await writeFile(tempPath, payload ? `${payload}\n` : "", "utf8");
		await rename(tempPath, this.filePath);
	}

	async append(entries: readonly ThinkingReplayEntry[]): Promise<void> {
		if (entries.length === 0) {
			return;
		}
		await mkdir(dirname(this.filePath), { recursive: true });
		const payload = entries.map((entry) => JSON.stringify(entry)).join("\n");
		await appendFile(this.filePath, `${payload}\n`, "utf8");
	}

	async clear(): Promise<void> {
		await rm(this.filePath, { force: true });
		if (this.options.legacyJsonFile) {
			await rm(this.options.legacyJsonFile, { force: true });
		}
	}

	private async migrateLegacyJson(): Promise<readonly ThinkingReplayEntry[]> {
		const legacyFile = this.options.legacyJsonFile;
		if (!legacyFile) {
			return [];
		}
		let entries: ThinkingReplayEntry[] = [];
		try {
			const parsed = JSON.parse(await readFile(legacyFile, "utf8")) as { entries?: unknown };
			entries = Array.isArray(parsed.entries) ? parsed.entries.filter(isReplayEntry) : [];
		} catch {
			return [];
		}
		if (entries.length > 0) {
			await this.save(entries);
		}
		await rm(legacyFile, { force: true });
		return entries;
	}

	private get filePath(): string {
		if (typeof this.storageFile === "string") {
			return this.storageFile;
		}
		return this.storageFile.fsPath ?? this.storageFile.path ?? "";
	}
}

export class ThinkingReplayStore {
	private readonly maxEntries: number;
	private readonly maxTotalBytes: number;
	readonly maxPendingTurnBytes: number;
	private readonly ttlMs: number;
	private readonly now: () => number;
	private readonly entries = new Map<string, ThinkingReplayEntry>();
	private readonly pending = new Map<string, PendingTurn>();
	// Exact matches can acquire a new lookup key when tool search refreshes
	// Copilot's inventory. Persist those bindings with the next completed turn.
	private readonly refreshedKeys = new Set<string>();
	private storage: ThinkingReplayStorage = new MemoryThinkingReplayStorage();
	private appendedSinceSave = 0;
	// Count all payloads in the append log, including superseded entries.
	// The live map alone cannot bound a log containing many repeated turns.
	private journalPayloadBytes = 0;
	private generation = 0;
	private operations = Promise.resolve();

	constructor(options: ThinkingReplayStoreOptions = {}) {
		this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
		this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
		this.maxPendingTurnBytes = options.maxPendingTurnBytes ?? DEFAULT_MAX_PENDING_TURN_BYTES;
		this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
		this.now = options.now ?? (() => Date.now());
	}

	private enqueue(operation: () => Promise<void>): Promise<void> {
		const result = this.operations.then(operation);
		// A failed explicit clear is reported to the caller; it cannot poison subsequent operations.
		this.operations = result.catch(() => {});
		return result;
	}

	async initialize(storage: ThinkingReplayStorage): Promise<void> {
		this.generation++;
		this.storage = storage;
		this.pending.clear();
		this.refreshedKeys.clear();
		this.entries.clear();
		this.appendedSinceSave = 0;
		this.journalPayloadBytes = 0;
		await this.mutate(() => this.compact(this.now(), this.entries.size > 0), true);
	}

	private restore(loaded: readonly ThinkingReplayEntry[]): void {
		// A foreign commit can land between an exact lookup and its next write.
		// Carry a learned inventory position across the refresh only if the
		// freshly loaded entry still has the same payload and timestamp.
		const bindings = new Map<string, ThinkingReplayEntry>();
		for (const [key, entry] of this.entries) {
			if (!isPersistentReplayScope(entry.replayScopeKey)) continue;
			if (this.refreshedKeys.delete(key)) bindings.set(key, entry);
			this.entries.delete(key);
		}
		// Another window may have appended or compacted since our last turn.
		this.journalPayloadBytes = 0;
		for (const entry of loaded) {
			this.journalPayloadBytes += entry.byteLength;
			const normalized = normalizeReplayEntry(entry);
			for (const callId of normalized.callIds ?? []) {
				this.entries.set(callReplayKey(normalized.modelId, callId, normalized.replayScopeKey), normalized);
			}
			if (normalized.callId) {
				this.entries.set(callReplayKey(normalized.modelId, normalized.callId, normalized.replayScopeKey), normalized);
			}
			if (normalized.assistantMessageKey) {
				this.entries.set(
					assistantReplayKey(normalized.modelId, normalized.assistantMessageKey, normalized.replayScopeKey),
					normalized
				);
			}
		}
		for (const [key, previous] of bindings) {
			const entry = this.entries.get(key);
			if (
				entry &&
				entry.capturedAt === previous.capturedAt &&
				replayPayloadIdentity(entry) === replayPayloadIdentity(previous)
			) {
				this.entries.set(key, previous);
				this.refreshedKeys.add(key);
			}
		}
	}

	private mutate(change: () => ReplayChange | undefined, initial = false): Promise<void> {
		const generation = this.generation;
		const storage = this.storage;
		return this.enqueue(async () => {
			if (generation !== this.generation) return;
			const update = ({ entries, invalidated }: ReplayRefresh) => {
				if (generation !== this.generation) return;
				if (invalidated) this.forget(invalidated);
				if (entries) this.restore(entries);
				return change();
			};
			if (storage.synchronize) return storage.synchronize(update, initial);
			const delta = update(initial ? { entries: await storage.load() } : {});
			if (delta) await storage[delta.kind](delta.entries);
		});
	}

	beginTurn(modelId: string): PendingThinkingTurn;
	beginTurn(input: BeginThinkingReplayTurnInput): PendingThinkingTurn;
	beginTurn(input: string | BeginThinkingReplayTurnInput): PendingThinkingTurn {
		const config: BeginThinkingReplayTurnInput =
			typeof input === "string"
				? {
						modelId: input,
						profileId: "legacy-reasoning-content",
						transport: "openai" as const,
						carrier: "reasoning_content" as const,
						historyKey: undefined,
						captureAssistantMessages: false,
						allowsMissingReplayPayload: false,
					}
				: input;
		const turnId = randomUUID();
		this.pending.set(turnId, {
			modelId: config.modelId,
			replayScopeKey: config.replayScopeKey,
			relocatedHistoryKey: config.relocatedHistoryKey,
			toolHistoryKey: config.toolHistoryKey,
			relocatedToolHistoryKey: config.relocatedToolHistoryKey,
			anthropicBlocks: [],
			profileId: config.profileId,
			transport: config.transport,
			carrier: config.carrier,
			callIds: new Map(),
			chunks: [],
			detailChunks: [],
			signatureChunks: [],
			redactedThinkingChunks: [],
			assistantContentChunks: [],
			historyKey: config.historyKey,
			bindCompaction: config.bindCompaction,
			continuation: config.continuation,
			captureAssistantMessages: config.captureAssistantMessages ?? false,
			allowsMissingReplayPayload: config.allowsMissingReplayPayload ?? false,
			observedWithoutReplayPayload: false,
			byteLength: 0,
			invalid: !config.modelId || !config.profileId,
		});
		return { turnId, modelId: config.modelId };
	}

	appendReasoning(turnId: string, text: string): void {
		this.appendReasoningText(turnId, text);
	}

	appendReasoningText(turnId: string, text: string): void {
		if (!text) {
			return;
		}
		const pending = this.pending.get(turnId);
		if (!pending) {
			return;
		}
		pending.byteLength += byteLength(text);
		if (pending.byteLength > this.maxPendingTurnBytes) {
			pending.invalid = true;
			return;
		}
		pending.chunks.push(text);
	}

	appendAssistantContent(turnId: string, text: string): void {
		if (!text) {
			return;
		}
		const pending = this.pending.get(turnId);
		// Tool-only profiles also need the visible reply to bind a tool group.
		if (
			!pending ||
			pending.invalid ||
			(!pending.captureAssistantMessages && !pending.toolHistoryKey && !pending.historyKey)
		) {
			return;
		}
		pending.byteLength += byteLength(text);
		if (pending.byteLength > this.maxPendingTurnBytes) {
			pending.invalid = true;
			return;
		}
		pending.assistantContentChunks.push(text);
	}

	markObservedWithoutReplayPayload(turnId: string): void {
		const pending = this.pending.get(turnId);
		if (pending) {
			pending.observedWithoutReplayPayload = true;
		}
	}

	appendReasoningDetails(turnId: string, details: readonly unknown[]): void {
		if (details.length === 0) {
			return;
		}
		const pending = this.pending.get(turnId);
		if (!pending) {
			return;
		}
		const serialized = JSON.stringify(details);
		pending.byteLength += byteLength(serialized);
		if (pending.byteLength > this.maxPendingTurnBytes) {
			pending.invalid = true;
			return;
		}
		pending.detailChunks.push(...details);
	}

	appendReasoningSignature(turnId: string, signature: string): void {
		if (!signature) {
			return;
		}
		const pending = this.pending.get(turnId);
		if (!pending) {
			return;
		}
		pending.byteLength += byteLength(signature);
		if (pending.byteLength > this.maxPendingTurnBytes) {
			pending.invalid = true;
			return;
		}
		pending.signatureChunks.push(signature);
	}

	appendRedactedThinkingData(turnId: string, data: string): void {
		if (!data) {
			return;
		}
		const pending = this.pending.get(turnId);
		if (!pending) {
			return;
		}
		pending.byteLength += byteLength(data);
		if (pending.byteLength > this.maxPendingTurnBytes) {
			pending.invalid = true;
			return;
		}
		pending.redactedThinkingChunks.push(data);
	}

	discardAnthropicBlocks(turnId: string): void {
		const pending = this.pending.get(turnId);
		if (!pending || pending.carrier !== "anthropic_thinking_block") return;
		pending.anthropicBlocks.length = 0;
		pending.observedWithoutReplayPayload = true;
	}

	appendAnthropicBlock(turnId: string, block: StoredAnthropicThinkingBlock): void {
		const pending = this.pending.get(turnId);
		if (!pending || pending.invalid || pending.observedWithoutReplayPayload) return;
		pending.byteLength += byteLength(JSON.stringify(block));
		if (
			!isStoredAnthropicThinkingBlock(block) ||
			pending.byteLength > this.maxPendingTurnBytes ||
			pending.anthropicBlocks.some((existing) => existing.index === block.index)
		) {
			pending.invalid = true;
			return;
		}
		pending.anthropicBlocks.push({ ...block });
	}

	recordToolCall(turnId: string, callId: string, name?: string, args?: unknown): void {
		const pending = this.pending.get(turnId);
		if (!pending) {
			return;
		}
		const keys =
			pending.toolHistoryKey || pending.historyKey
				? toolReplayKeys(pending.replayScopeKey, pending, callId, name, args)
				: { exact: callId };
		// A duplicate would collapse the original group into a smaller replayable turn.
		if (!keys.exact || pending.callIds.has(keys.exact)) {
			pending.invalid = true;
			return;
		}
		pending.callIds.set(keys.exact, keys.relocated);
	}

	async commit(turnId: string): Promise<void> {
		if (!this.pending.has(turnId)) return;
		await this.mutate(() => this.finish(turnId));
	}

	private finish(turnId: string): ReplayChange | undefined {
		const pending = this.pending.get(turnId);
		this.pending.delete(turnId);
		if (!pending || pending.invalid) {
			return;
		}

		const anthropicBlocks = pending.anthropicBlocks.length
			? pending.anthropicBlocks.sort((a, b) => a.index - b.index)
			: undefined;
		// Keep the single-block view for old consumers without joining different signatures.
		const single = anthropicBlocks?.length === 1 ? anthropicBlocks[0] : undefined;
		const reasoningContent = single?.type === "thinking" ? single.thinking : pending.chunks.join("") || undefined;
		const reasoningDetails = pending.detailChunks.length ? pending.detailChunks : undefined;
		const redactedThinkingData =
			single?.type === "redacted_thinking" ? single.data : pending.redactedThinkingChunks.join("") || undefined;
		const reasoningSignature =
			single?.type === "thinking" ? single.signature : pending.signatureChunks.join("") || undefined;
		const hasReplayPayload =
			pending.carrier === "reasoning_details" ||
			pending.carrier === "responses_output" ||
			pending.carrier === "vertex_parts"
				? !!reasoningDetails
				: !!(reasoningContent || redactedThinkingData || anthropicBlocks);
		const observedWithoutReplayPayload =
			!hasReplayPayload &&
			(pending.carrier === "anthropic_thinking_block" ||
				pending.allowsMissingReplayPayload ||
				pending.observedWithoutReplayPayload)
				? true
				: undefined;
		if (!hasReplayPayload && !observedWithoutReplayPayload) return;

		const { modelId, replayScopeKey, profileId, transport, carrier } = pending;
		const capturedAt = this.now();
		const payload = {
			reasoningContent,
			reasoningDetails,
			reasoningSignature,
			redactedThinkingData,
			anthropicBlocks,
			observedWithoutReplayPayload,
		};
		const payloadSize = anthropicBlocks
			? byteLength(JSON.stringify(anthropicBlocks))
			: byteLength(reasoningContent ?? "") +
				(reasoningDetails ? byteLength(JSON.stringify(reasoningDetails)) : 0) +
				byteLength(reasoningSignature ?? "") +
				byteLength(redactedThinkingData ?? "");
		const identity = {
			modelId,
			replayScopeKey,
			profileId,
			transport,
			carrier,
			capturedAt,
			...(pending.continuation && { continuation: pending.continuation }),
		};
		const entry: ThinkingReplayEntry = { ...identity, ...payload, byteLength: payloadSize };
		if (pending.callIds.size) {
			// A parallel turn owns one payload. Never silently overwrite a conflicting call id.
			const callIds = [...pending.callIds.keys()];
			const textKey =
				pending.toolHistoryKey || pending.historyKey
					? toolAssistantTextKey(pending.assistantContentChunks.join(""))
					: undefined;
			const groupKey = textKey && relocatedToolGroupKey([...pending.callIds.values()], textKey);
			const keys = callIds.map((id) => callReplayKey(modelId, id, replayScopeKey));
			const conflict = keys.some((key) => {
				const existing = this.entries.get(key);
				return (
					existing &&
					this.isFresh(existing, capturedAt) &&
					replayPayloadIdentity(existing) !== replayPayloadIdentity(entry)
				);
			});
			const shared: ThinkingReplayEntry = {
				...(conflict ? { ...identity, conflictingReplayPayload: true, byteLength: 0 } : entry),
				callIds,
				toolAssistantTextKey: textKey,
				relocatedToolGroupKey: groupKey,
			};
			for (const key of keys) this.entries.set(key, shared);
			return this.persistCommitted(shared);
		}

		const content = pending.assistantContentChunks.join("");
		if (!pending.captureAssistantMessages || !pending.historyKey || !content) return;
		const assistant = { role: "assistant" as const, content };
		const assistantMessageKey = buildOpenAIAssistantReplayKey(pending.historyKey, assistant);
		const relocatedAssistantKey = pending.relocatedHistoryKey
			? buildOpenAIAssistantReplayKey(pending.relocatedHistoryKey, assistant)
			: undefined;
		let compaction = pending.bindCompaction?.(content);
		// Remember ambiguity on the newer binding too. Pruning the older branch
		// must never turn a previously ambiguous summary into a replay key.
		if (compaction)
			for (const previous of this.entries.values()) {
				const other = previous.compaction;
				if (
					other &&
					other.target === compaction.target &&
					previous.modelId === modelId &&
					previous.replayScopeKey === replayScopeKey &&
					previous.profileId === profileId &&
					previous.carrier === carrier &&
					this.isFresh(previous, capturedAt) &&
					(previous.conflictingReplayPayload ||
						other.ambiguous ||
						other.source !== compaction.source ||
						(other.sourceTools ?? other.source) !== (compaction.sourceTools ?? compaction.source))
				) {
					compaction = { ...compaction, ambiguous: true };
					break;
				}
			}
		const storageKey = assistantReplayKey(modelId, assistantMessageKey, replayScopeKey);
		const existing = this.entries.get(storageKey);
		const saved: ThinkingReplayEntry =
			existing && this.isFresh(existing, capturedAt) && replayPayloadIdentity(existing) !== replayPayloadIdentity(entry)
				? {
						...identity,

						// Keep ambiguous targets ineligible after a summary is regenerated.
						compaction: compaction ?? existing.compaction,
						assistantMessageKey,
						relocatedAssistantKey,
						conflictingReplayPayload: true,
						byteLength: 0,
					}
				: { ...entry, ...(compaction && { compaction }), assistantMessageKey, relocatedAssistantKey };
		this.entries.set(storageKey, saved);
		return this.persistCommitted(saved);
	}

	abort(turnId: string): void {
		this.pending.delete(turnId);
	}

	lookup(input: ThinkingReplayLookupInput): ThinkingReplayEntry | undefined;
	lookup(modelId: string, callId: string): ThinkingReplayEntry | undefined;
	lookup(inputOrModelId: string | ThinkingReplayLookupInput, callId?: string): ThinkingReplayEntry | undefined {
		const lookupInput = typeof inputOrModelId === "string" ? undefined : inputOrModelId;
		const keyModelId = typeof inputOrModelId === "string" ? inputOrModelId : inputOrModelId.modelId;
		const keyCallId = typeof inputOrModelId === "string" ? (callId ?? "") : inputOrModelId.callId;
		const storageKey = callReplayKey(keyModelId, keyCallId, lookupInput?.replayScopeKey);
		const entry = this.entries.get(storageKey);
		if (!entry || !this.isFresh(entry, this.now())) {
			if (entry) {
				this.entries.delete(storageKey);
			}
			return undefined;
		}
		if (lookupInput) {
			const normalized = normalizeReplayEntry(entry);
			if (normalized.carrier !== lookupInput.carrier) {
				return undefined;
			}
			if (normalized.profileId !== lookupInput.profileId && normalized.profileId !== "legacy-reasoning-content") {
				return undefined;
			}
			if (lookupInput.carrier !== "reasoning_content" && normalized.profileId === "legacy-reasoning-content") {
				return undefined;
			}
			return normalized;
		}
		return entry;
	}

	/** A moved MCP inventory may recover one complete, still-live tool group. */
	lookupRelocatedToolGroup(
		input: Omit<ThinkingReplayLookupInput, "callId">,
		groupKey: string,
		size: number
	): ThinkingReplayEntry | undefined {
		let match: ThinkingReplayEntry | undefined;
		const now = this.now();
		for (const entry of this.entries.values()) {
			if (
				entry === match ||
				entry.relocatedToolGroupKey !== groupKey ||
				entry.replayScopeKey !== input.replayScopeKey ||
				entry.modelId !== input.modelId ||
				entry.profileId !== input.profileId ||
				entry.carrier !== input.carrier ||
				!this.isFresh(entry, now)
			)
				continue;
			// Partially superseded parallel groups must not be revived via the alias.
			if (
				match ||
				entry.conflictingReplayPayload ||
				entry.callIds?.length !== size ||
				(entry.originalToolGroupSize ?? size) !== size ||
				entry.callIds.some((id) => this.entries.get(callReplayKey(input.modelId, id, input.replayScopeKey)) !== entry)
			) {
				return { modelId: input.modelId, conflictingReplayPayload: true, capturedAt: now, byteLength: 0 };
			}
			match = entry;
		}
		return match;
	}

	/** Never use a summary or call ID as a global alias. Only one committed,
	 * unexpired source in this exact conversation can authorize a fallback. */
	retainedPrefix(
		input: Omit<ThinkingReplayLookupInput, "callId">,
		target: string,
		kind: "compaction" | "continuation" = "compaction"
	) {
		if (!input.replayScopeKey || input.replayScopeKey.startsWith("unidentified:")) return;
		let match: ReplayPrefix | undefined;
		const now = this.now();
		for (const entry of this.entries.values()) {
			const link = entry[kind];
			if (
				!link ||
				link.target !== target ||
				entry.replayScopeKey !== input.replayScopeKey ||
				entry.modelId !== input.modelId ||
				entry.profileId !== input.profileId ||
				entry.carrier !== input.carrier ||
				!this.isFresh(entry, now)
			)
				continue;
			const tools = link.sourceTools ?? link.source;
			if (
				link.ambiguous ||
				entry.conflictingReplayPayload ||
				(match && (match.historyKey !== link.source || match.toolHistoryKey !== tools))
			)
				return;
			match = { historyKey: link.source, toolHistoryKey: tools };
		}
		return match;
	}

	lookupAssistant(input: AssistantThinkingReplayLookupInput): ThinkingReplayEntry | undefined {
		const storageKey = assistantReplayKey(input.modelId, input.assistantMessageKey, input.replayScopeKey);
		const exact = this.entries.get(storageKey);
		const matches = (entry: ThinkingReplayEntry) =>
			entry.replayScopeKey === input.replayScopeKey &&
			entry.modelId === input.modelId &&
			entry.profileId === input.profileId &&
			entry.carrier === input.carrier &&
			this.isFresh(entry, this.now());
		if (exact && matches(exact)) {
			// A later tool inventory may supersede the one preceding this exact
			// assistant turn. Learn the new position only while the original
			// history is still present. A loose match must never teach another.
			if (
				!input.readOnly &&
				input.replayScopeKey &&
				exact.relocatedAssistantKey &&
				input.relocatedAssistantKey &&
				exact.relocatedAssistantKey !== input.relocatedAssistantKey &&
				!exact.conflictingReplayPayload
			) {
				this.entries.set(storageKey, { ...exact, relocatedAssistantKey: input.relocatedAssistantKey });
				this.refreshedKeys.add(storageKey);
			}
			return exact;
		}
		if (!input.replayScopeKey || !input.relocatedAssistantKey) return undefined;
		// Only a uniquely attributable reminder move may recover a missed exact match.
		let match: ThinkingReplayEntry | undefined;
		for (const entry of this.entries.values()) {
			if (entry.relocatedAssistantKey !== input.relocatedAssistantKey || !matches(entry)) continue;
			if (match && replayPayloadIdentity(match) !== replayPayloadIdentity(entry)) {
				return { modelId: input.modelId, conflictingReplayPayload: true, capturedAt: entry.capturedAt, byteLength: 0 };
			}
			match = entry;
		}
		return match;
	}

	async prune(now = this.now(), forceSave = false): Promise<void> {
		await this.mutate(() => this.compact(now, forceSave));
	}

	private compact(now: number, forceSave: boolean): ReplayChange | undefined {
		const before = this.uniqueEntryCount();
		for (const [key, entry] of this.entries) {
			if (!this.isFresh(entry, now)) {
				this.entries.delete(key);
			}
		}

		this.pruneByCount();
		this.pruneByBytes();
		if (forceSave || this.uniqueEntryCount() !== before) return this.saveSnapshot();
	}

	private forget(matches: (modelId: string) => boolean): void {
		for (const [key, entry] of this.entries) {
			if (!matches(entry.modelId)) continue;
			this.entries.delete(key);
			this.refreshedKeys.delete(key);
		}
		for (const [turnId, pending] of this.pending) {
			if (matches(pending.modelId)) this.pending.delete(turnId);
		}
	}

	async clear(): Promise<void> {
		const storage = this.storage;
		const generation = ++this.generation;
		this.forget(() => true);
		this.appendedSinceSave = 0;
		this.journalPayloadBytes = 0;
		await this.enqueue(async () => {
			await storage.clear();
			if (generation === this.generation) this.entries.clear();
		});
	}

	async clearModel(modelId: string): Promise<void> {
		if (!modelId) throw new Error("A model is required to clear its replay cache.");
		const storage = this.storage;
		const isSelected = (id: string) => id === modelId;
		this.forget(isSelected);
		await this.enqueue(async () => {
			if (storage === this.storage) this.forget(isSelected);
			if (storage.clearModel) return storage.clearModel(modelId);
			const saved = await storage.load();
			if (saved.some((entry) => isSelected(entry.modelId))) {
				await storage.save(saved.filter((entry) => !isSelected(entry.modelId)));
			}
		});
	}

	limits(): { ttlMs: number; maxEntries: number; maxTotalBytes: number } {
		return { ttlMs: this.ttlMs, maxEntries: this.maxEntries, maxTotalBytes: this.maxTotalBytes };
	}

	modelStats(): readonly (ThinkingReplayStats & { readonly modelId: string })[] {
		const models = new Map<string, { modelId: string; entryCount: number; totalBytes: number; pendingCount: number }>();
		function forModel(modelId: string) {
			let row = models.get(modelId);
			if (!row) {
				row = { modelId, entryCount: 0, totalBytes: 0, pendingCount: 0 };
				models.set(modelId, row);
			}
			return row;
		}
		for (const entry of new Set(this.entries.values())) {
			const row = forModel(entry.modelId);
			row.entryCount++;
			row.totalBytes += entry.byteLength;
		}
		for (const turn of this.pending.values()) forModel(turn.modelId).pendingCount++;
		return [...models.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
	}

	stats(): ThinkingReplayStats {
		const unique = this.snapshot();
		return {
			entryCount: unique.length,
			totalBytes: unique.reduce((sum, entry) => sum + entry.byteLength, 0),
			pendingCount: this.pending.size,
		};
	}

	/** Append the committed entry and enforce caps; compact when due. */
	private persistCommitted(entry: ThinkingReplayEntry): ReplayChange {
		const changed = [entry];
		for (const key of this.refreshedKeys) {
			const previous = this.entries.get(key);
			if (previous && previous !== entry && this.isFresh(previous, this.now())) changed.push(previous);
		}
		this.refreshedKeys.clear();
		this.appendedSinceSave += changed.length;
		for (const record of changed) this.journalPayloadBytes += record.byteLength;
		const compactLog =
			this.appendedSinceSave >= COMPACTION_APPEND_THRESHOLD || this.journalPayloadBytes > this.maxTotalBytes;
		return (
			this.compact(this.now(), compactLog) ?? {
				kind: "append",
				entries: changed,
			}
		);
	}

	private saveSnapshot(): ReplayChange {
		this.refreshedKeys.clear();
		this.appendedSinceSave = 0;
		const entries = this.snapshot();
		this.journalPayloadBytes = entries.reduce((sum, entry) => sum + entry.byteLength, 0);
		return { kind: "save", entries };
	}

	private isFresh(entry: ThinkingReplayEntry, now: number): boolean {
		return entry.capturedAt + this.ttlMs >= now;
	}

	private uniqueEntryCount(): number {
		return new Set(this.entries.values()).size;
	}

	private pruneByCount(): void {
		while (this.uniqueEntryCount() > this.maxEntries) {
			if (!this.evictOldestEntry()) {
				return;
			}
		}
	}

	private pruneByBytes(): void {
		while (this.stats().totalBytes > this.maxTotalBytes) {
			if (!this.evictOldestEntry()) {
				return;
			}
		}
	}

	/** Remove the oldest unique entry along with every key that references it. */
	private evictOldestEntry(): boolean {
		let oldest: ThinkingReplayEntry | undefined;
		for (const entry of this.entries.values()) {
			if (!oldest || entry.capturedAt < oldest.capturedAt) {
				oldest = entry;
			}
		}
		if (!oldest) {
			return false;
		}
		for (const [key, entry] of this.entries) {
			if (entry === oldest) {
				this.entries.delete(key);
			}
		}
		return true;
	}

	private snapshot(): ThinkingReplayEntry[] {
		// A later turn can supersede just one ID of a parallel call. Persist only
		// the remaining bindings so reload order cannot undo conflict markers.
		const live = [...new Set(this.entries.values())].map((entry) => {
			if (!entry.callIds || entry.callIds.length < 2) return entry;
			const callIds = entry.callIds.filter(
				(id) => this.entries.get(callReplayKey(entry.modelId, id, entry.replayScopeKey)) === entry
			);
			// The remaining bindings still belong to the original parallel turn.
			// Never reinterpret them as a complete smaller turn on restart.
			return callIds.length === entry.callIds.length
				? entry
				: {
						...entry,
						callIds,
						originalToolGroupSize: entry.originalToolGroupSize ?? entry.callIds.length,
					};
		});
		return live.sort((a, b) => a.capturedAt - b.capturedAt);
	}
}

export const thinkingReplayStore = new ThinkingReplayStore();
