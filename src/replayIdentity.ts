import { createHmac, randomBytes } from "crypto";

export interface ReplayIdentity {
	readonly workspace?: string;
	readonly apiKey: string;
	readonly endpoint: string;
	readonly deploymentId?: string;
	readonly modelId: string;
	readonly transport: string;
	readonly profileId: string;
	readonly conversationId?: unknown;
}

export function replayNamespace(root: string, masterKey?: Buffer) {
	return {
		root,
		memoryScopeKey: randomBytes(32),
		persistentScopeKey: masterKey
			? createHmac("sha256", masterKey).update("infiniai/replay/v3/scope").digest()
			: undefined,
	};
}

let local = replayNamespace("");

/** Rotate the process-only key whenever the backing store changes. */
export function configureReplayIdentity(workspace: string, masterKey?: Buffer): void {
	local = replayNamespace(workspace, masterKey);
}

function validId(id: unknown): id is string {
	return typeof id === "string" && id.length > 0 && id.length <= 512 && id.trim() === id;
}

/** Optional host hint, absent on some requests. Never send it to the model. */
export function getConversationId(options: {
	readonly modelOptions?: Readonly<Record<string, unknown>>;
}): string | undefined {
	const id = options.modelOptions?._conversationId;
	return validId(id) ? id : undefined;
}

/**
 * Wire identifiers are independent of the local replay index and its storage mode.
 * The account credential keys two separate HMAC domains. Even memory-only sessions
 * can resume without persisting a new identifier or opening SecretStorage.
 */
export function requestAffinity(input: ReplayIdentity, usePromptCacheKey: boolean, namespace = local) {
	if (!validId(input.conversationId) || !input.apiKey || !input.endpoint) return {};
	const context = JSON.stringify([
		input.workspace ?? namespace.root,
		input.endpoint.replace(/\/+$/, ""),
		input.deploymentId ?? null,
		input.modelId,
		input.transport,
		input.profileId,
		input.conversationId,
	]);
	const derive = (purpose: string) =>
		createHmac("sha256", input.apiKey)
			.update(`genstudio/affinity/v1/${purpose}\0`)
			.update(context)
			.digest("hex")
			.slice(0, 32);
	return {
		sessionId: derive("session"),
		promptCacheKey: usePromptCacheKey && input.transport === "responses" ? derive("prompt-cache") : undefined,
	};
}

/** Never persist credentials, provider labels, or raw session identifiers. */
export function createReplayScope(input: ReplayIdentity, namespace = local): string {
	const conversation = validId(input.conversationId) ? input.conversationId : undefined;
	const workspace = input.workspace ?? namespace.root;
	const persistentKey =
		conversation && workspace && input.apiKey && input.endpoint ? namespace.persistentScopeKey : undefined;
	const fingerprint = createHmac("sha256", persistentKey ?? namespace.memoryScopeKey)
		.update(
			JSON.stringify([
				workspace,
				input.apiKey,
				input.endpoint.replace(/\/+$/, ""),
				input.modelId,
				input.transport,
				input.profileId,
				conversation ?? null,
				...(input.deploymentId ? [input.deploymentId] : []),
			])
		)
		.digest("hex");
	return `${persistentKey ? "v3" : conversation ? "memory" : "unidentified"}:${fingerprint}`;
}

export function isPersistentReplayScope(value: unknown): value is string {
	return typeof value === "string" && /^v3:[a-f0-9]{64}$/.test(value);
}
