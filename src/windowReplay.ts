import { join } from "path";
import { openReplayStorage } from "./replayEncryption";
import {
	getConversationId,
	replayNamespace,
	requestAffinity,
	createReplayScope,
	type ReplayIdentity,
} from "./replayIdentity";
import { ThinkingReplayStore, thinkingReplayStore } from "./thinkingReplayStore";
import type { ThinkingReplayStoreMode } from "./thinkingMode";

// Copilot may send successive requests through different extension hosts.
// Do not use the serving window's workspace as the origin of a Copilot chat.
export const copilotReplayStore = new ThinkingReplayStore();
let shared: ReturnType<typeof replayNamespace> | undefined;

export async function initializeWindowReplay(
	workspaceRoot: string,
	globalRoot: string,
	mode: ThinkingReplayStoreMode,
	secrets: Parameters<typeof openReplayStorage>[2],
	warn: (message: string) => void
) {
	// Keep the old workspace store separate, including the no-folder store at
	// globalRoot. There is no trustworthy session identifier in an old record
	// from which to rebuild its HMAC in another namespace.
	const workspace = await openReplayStorage(workspaceRoot, mode, secrets, warn, globalRoot);
	await thinkingReplayStore.initialize(workspace);
	let next: typeof shared;
	const copilot = await openReplayStorage(
		join(globalRoot, "copilot-sessions"),
		mode,
		secrets,
		warn,
		globalRoot,
		(root, key) => {
			next = replayNamespace(root, key);
		}
	);
	await copilotReplayStore.initialize(copilot);
	shared = next;
	return { workspace, copilot };
}

// The VS Code 1.151 BYOK bridge supplies its session UUID and thinking hint.
// These are routing hints, not credentials. Account, deployment, endpoint,
// protocol, model, profile, conversation and history still have to match.
const sessionUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function windowReplay(
	options: { readonly modelOptions?: Readonly<Record<string, unknown>> },
	route: Omit<ReplayIdentity, "workspace" | "conversationId">,
	usePromptCacheKey: boolean
) {
	const conversationId = getConversationId(options);
	const namespace =
		shared && conversationId && sessionUuid.test(conversationId) && options.modelOptions?._enableThinking === true
			? shared
			: undefined;
	const identity = { ...route, conversationId };
	return {
		conversationId,
		store: namespace ? copilotReplayStore : thinkingReplayStore,
		replayScopeKey: createReplayScope(identity, namespace),
		...requestAffinity(identity, usePromptCacheKey, namespace),
	};
}
