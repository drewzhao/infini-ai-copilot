import { localRetainedTarget } from "./localCompaction";
import {
	localContinuation,
	hasCompactedPrefix,
	type CompactionBinding,
	toolContinuation,
	messagesContinuation,
	retainedHistory,
} from "./copilotCompaction";
import { restoreSearchPrefixes, type SearchGroup } from "./toolSearchReplay";
import {
	needsToolHistory,
	normalizeToolArguments,
	openAIReplayPrefix,
	type ReplayPrefix,
	toolAssistantTextKey,
	toolReplayKeys,
	type ToolReplayKeys,
	relocatedToolGroupKey,
} from "./replayFingerprint";
import type { OpenAIChatMessage, ProviderReasoningDetail } from "./openai/openaiTypes";
import type { ReasoningDialectProfile, ReplayCarrier } from "./reasoningDialect";
import type {
	AnthropicContentBlock,
	AnthropicMessage,
	AnthropicRequestBody,
	AnthropicToolUseBlock,
} from "./anthropic/anthropicTypes";
import {
	anthropicReplayPrefix,
	restoreAnthropicBlocks,
	signedMessagesPrefix,
	type StoredAnthropicThinkingBlock,
} from "./anthropicReplay";
import type { StoredReplayCarrier, ThinkingReplayEntry, ThinkingReplayStore } from "./thinkingReplayStore";
import { buildOpenAIAssistantReplayKey, isStoredReplayCarrier } from "./thinkingReplayStore";

export interface ThinkingReplayPreflight<TMessage = OpenAIChatMessage> {
	readonly messages: TMessage[];
	readonly capturePrefix?: ReplayPrefix;
	readonly continuation?: CompactionBinding;
	readonly allRequiredReasoningReplayed: boolean;
	readonly hasAssistantToolCalls: boolean;
	readonly hasAssistantMessagesRequiringReplay: boolean;
	readonly replayedCount: number;
	readonly observedWithoutReplayPayloadCount: number;
	/** Unlike the payload count, parallel calls belong to a single assistant turn. */
	readonly emptyTurnIndexes?: readonly number[];
	readonly missingCallIds: readonly string[];
	readonly conflictingCallIds: readonly string[];
	readonly missingAssistantMessageIndexes: readonly number[];
	readonly conflictingAssistantMessageIndexes: readonly number[];
}

export interface ThinkingReplayRequestDecision {
	readonly allowThinkingRoundTrip: boolean;
	readonly failLocalReason: string | undefined;
	readonly resetThinkingHistory?: boolean;
	readonly resetReason?: "missing" | "conflict" | "missing-and-conflict";
}

export interface ThinkingReplayFailureContext {
	readonly modelId?: string;
	readonly transport?: string;
	readonly profileId?: string;
	readonly carrier?: string;
}

export const THINKING_REPLAY_MISS_ERROR =
	"Reasoning cannot be resumed for this conversation because prior assistant reasoning context is not available. " +
	"This can happen after cache expiry, clearing the replay cache, switching models, switching storage scopes, " +
	"or enabling reasoning mid-chat. Start a new chat to use reasoning with this model, or remove the reasoning " +
	"opt-in to continue this chat without thinking.";

function formatShortList(values: readonly string[], maxItems = 5): string {
	if (values.length <= maxItems) {
		return values.join(",");
	}
	return `${values.slice(0, maxItems).join(",")},+${values.length - maxItems} more`;
}

export function buildThinkingReplayMissError(
	preflight: ThinkingReplayPreflight<unknown>,
	context: ThinkingReplayFailureContext = {}
): string {
	const details: string[] = [];
	if (context.modelId) {
		details.push(`model=${context.modelId}`);
	}
	if (context.transport) {
		details.push(`transport=${context.transport}`);
	}
	if (context.profileId) {
		details.push(`profile=${context.profileId}`);
	}
	if (context.carrier) {
		details.push(`carrier=${context.carrier}`);
	}
	if (preflight.missingCallIds.length > 0) {
		details.push(`missingToolCalls=${preflight.missingCallIds.length}`);
	}
	if (preflight.conflictingCallIds.length > 0) {
		details.push(`conflictingToolCalls=${preflight.conflictingCallIds.length}`);
	}
	if (preflight.missingAssistantMessageIndexes.length > 0) {
		details.push(
			`missingAssistantMessageIndexes=${formatShortList(preflight.missingAssistantMessageIndexes.map(String))}`
		);
	}
	if (preflight.conflictingAssistantMessageIndexes.length > 0) {
		details.push(
			`conflictingAssistantMessageIndexes=${formatShortList(preflight.conflictingAssistantMessageIndexes.map(String))}`
		);
	}

	return details.length > 0
		? `${THINKING_REPLAY_MISS_ERROR} Details: ${details.join("; ")}.`
		: THINKING_REPLAY_MISS_ERROR;
}

function resolveReplayCarrier(profile: ReasoningDialectProfile | undefined): StoredReplayCarrier {
	const carrier = profile?.replayCarrier ?? "reasoning_content";
	return isStoredReplayCarrier(carrier) ? carrier : "reasoning_content";
}

function lookupToolGroup(
	input: {
		readonly modelId: string;
		readonly profile?: ReasoningDialectProfile;
		readonly store: ThinkingReplayStore;
		readonly replayScopeKey?: string;
	},
	carrier: StoredReplayCarrier,
	keys: readonly ToolReplayKeys[],
	textKey: string
): (ThinkingReplayEntry | undefined)[] {
	const scope = {
		modelId: input.modelId,
		profileId: input.profile?.id ?? "legacy-reasoning-content",
		replayScopeKey: input.replayScopeKey,
		carrier,
	};
	const ids = keys.map((key) => key.exact);
	const exact = ids.map((callId) =>
		!callId
			? undefined
			: !input.profile && !input.replayScopeKey
				? input.store.lookup(input.modelId, callId)
				: input.store.lookup({ ...scope, callId })
	);
	if (!needsToolHistory(input.replayScopeKey)) return exact;
	// Exact evidence, even a partial group or conflict, rules out a fallback.
	if (exact.some(Boolean))
		return exact.map((entry) =>
			entry && !sameToolGroup(entry, ids, textKey) ? { ...entry, conflictingReplayPayload: true } : entry
		);
	const groupKey = relocatedToolGroupKey(
		keys.map((key) => key.relocated),
		textKey
	);
	if (!groupKey) return exact;
	const entry = input.store.lookupRelocatedToolGroup(scope, groupKey, keys.length);
	return keys.map(() => entry);
}

function verifySearch(input: Parameters<typeof lookupToolGroup>[0], carrier: StoredReplayCarrier) {
	return (prefix: ReplayPrefix, { calls, textKey }: SearchGroup) => {
		const keys = calls.map((call) => toolReplayKeys(input.replayScopeKey, prefix, call.id, call.name, call.input));
		const expected = relocatedToolGroupKey(
			keys.map((key) => key.relocated),
			textKey
		);
		if (!expected) return false;
		const entries = lookupToolGroup(input, carrier, keys, textKey);
		return entries.every(
			(entry) => entry && !entry.conflictingReplayPayload && entry.relocatedToolGroupKey === expected
		);
	};
}

function replayPayloadKey(entry: ThinkingReplayEntry, carrier: StoredReplayCarrier): string | undefined {
	if (carrier === "reasoning_details") {
		return entry.reasoningDetails ? JSON.stringify(entry.reasoningDetails) : undefined;
	}
	return entry.reasoningContent;
}

/** A parallel reply is indivisible. Do not move its reasoning to a subset,
 * duplicate, or a mixture of calls from two regenerated replies. */
function sameToolGroup(entry: ThinkingReplayEntry, keys: readonly (string | undefined)[], textKey: string): boolean {
	const expected = entry.callIds ?? (entry.callId ? [entry.callId] : []);
	return (
		entry.toolAssistantTextKey === textKey &&
		(entry.originalToolGroupSize ?? expected.length) === expected.length &&
		expected.length === keys.length &&
		new Set(keys).size === keys.length &&
		keys.every((key, index) => !!key && expected[index] === key)
	);
}

function messageHasReplayCarrier(message: OpenAIChatMessage, carrier: ReplayCarrier): boolean {
	if (carrier === "reasoning_details") {
		return Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0;
	}
	if (carrier === "reasoning_content" || carrier === "think_tag_content") {
		return typeof message.reasoning_content === "string" && message.reasoning_content.length > 0;
	}
	return false;
}

export function applyThinkingReplay(input: {
	readonly modelId: string;
	readonly profile?: ReasoningDialectProfile;
	readonly messages: readonly OpenAIChatMessage[];
	readonly localTranscript?: string;
	readonly allowAssistantLookup?: boolean;
	readonly store: ThinkingReplayStore;
	readonly replayScopeKey?: string;
}): ThinkingReplayPreflight {
	const missingCallIds: string[] = [];
	const conflictingCallIds: string[] = [];
	const missingAssistantMessageIndexes: number[] = [];
	const conflictingAssistantMessageIndexes: number[] = [];
	let hasAssistantToolCalls = false;
	let hasAssistantMessagesRequiringReplay = false;
	let replayedCount = 0;
	let observedWithoutReplayPayloadCount = 0;
	const emptyTurnIndexes: number[] = [];
	const carrier = resolveReplayCarrier(input.profile);
	const replayAllAssistantMessages =
		input.allowAssistantLookup !== false && input.profile?.replayScope === "all-assistant-messages";

	const prefixes = new Map<number, ReplayPrefix>();
	const current =
		replayAllAssistantMessages || needsToolHistory(input.replayScopeKey)
			? openAIReplayPrefix(input.messages, prefixes)
			: undefined;
	const lookupScope = {
		modelId: input.modelId,
		replayScopeKey: input.replayScopeKey,
		profileId: input.profile?.id ?? "legacy-reasoning-content",
		carrier,
	};
	const localTarget = input.localTranscript ? localRetainedTarget(input.messages, input.localTranscript) : undefined;
	const continuation = input.localTranscript ? localContinuation : toolContinuation;
	const retained = retainedHistory(
		!!(
			replayAllAssistantMessages &&
			input.profile?.allowsMissingReplayPayload &&
			!input.profile.resetThinkingHistoryOnReplayGap &&
			(localTarget || hasCompactedPrefix(input.messages))
		),
		input.store,
		lookupScope,
		input.messages,
		prefixes,
		continuation,
		localTarget
	);
	const capturePrefix = restoreSearchPrefixes(
		input.messages,
		prefixes,
		openAIReplayPrefix,
		verifySearch(input, carrier)
	);

	const messages = input.messages.map((message, messageIndex) => {
		if (message.role !== "assistant") {
			return { ...message };
		}

		const hasToolCalls = !!message.tool_calls && message.tool_calls.length > 0;
		if (hasToolCalls) {
			hasAssistantToolCalls = true;
		}
		if (hasToolCalls || replayAllAssistantMessages) {
			hasAssistantMessagesRequiringReplay = true;
		}
		if (!hasToolCalls && !replayAllAssistantMessages) {
			return { ...message };
		}

		if (messageHasReplayCarrier(message, carrier)) {
			return { ...message };
		}

		if (hasToolCalls && message.tool_calls) {
			const replayByCallId: Array<{ callId: string; entry: ThinkingReplayEntry; payloadKey: string }> = [];
			const prefix = prefixes.get(messageIndex);
			const textKey = toolAssistantTextKey(
				typeof message.content === "string"
					? message.content
					: (message.content ?? []).map((part) => part.text ?? "").join("")
			);
			const keys = (prefix?: ReplayPrefix) =>
				message.tool_calls!.map((call) =>
					toolReplayKeys(
						input.replayScopeKey,
						prefix,
						call.id,
						call.function.name,
						normalizeToolArguments(call.function.arguments)
					)
				);
			let entries = lookupToolGroup(input, carrier, keys(prefix), textKey);
			const source = entries.some(Boolean) ? undefined : retained.prefix(messageIndex);
			if (source) entries = lookupToolGroup(input, carrier, keys(source), textKey);
			for (const [index, toolCall] of message.tool_calls.entries()) {
				if (!toolCall.id) {
					missingCallIds.push("<missing>");
					continue;
				}
				const entry = entries[index];
				if (entry?.conflictingReplayPayload) {
					conflictingCallIds.push(toolCall.id);
					continue;
				}
				const payloadKey = entry?.observedWithoutReplayPayload
					? "observed-without-replay-payload"
					: entry
						? replayPayloadKey(entry, carrier)
						: undefined;
				if (!entry || !payloadKey) {
					missingCallIds.push(toolCall.id);
					continue;
				}
				replayByCallId.push({ callId: toolCall.id, entry, payloadKey });
			}
			observedWithoutReplayPayloadCount += replayByCallId.filter(
				({ entry }) => entry.observedWithoutReplayPayload === true
			).length;

			if (replayByCallId.length !== message.tool_calls.length) {
				return { ...message };
			}

			const first = replayByCallId[0];
			if (!first) {
				return { ...message };
			}
			if (replayByCallId.some((entry) => entry.payloadKey !== first.payloadKey)) {
				conflictingCallIds.push(...replayByCallId.map((entry) => entry.callId));
				return { ...message };
			}
			if (source) retained.matchedTurn(messageIndex, source);
			if (first.entry.observedWithoutReplayPayload) {
				emptyTurnIndexes.push(messageIndex);
				return { ...message };
			}

			replayedCount++;
			if (carrier === "reasoning_details") {
				return {
					...message,
					reasoning_details: [...(first.entry.reasoningDetails ?? [])] as ProviderReasoningDetail[],
				};
			}
			return { ...message, reasoning_content: first.entry.reasoningContent };
		}

		const { historyKey, relocatedHistoryKey } = prefixes.get(messageIndex)!;
		const assistantMessageKey = buildOpenAIAssistantReplayKey(historyKey, message);
		let entry = input.store.lookupAssistant({
			modelId: input.modelId,
			assistantMessageKey,
			replayScopeKey: input.replayScopeKey,
			relocatedAssistantKey: relocatedHistoryKey
				? buildOpenAIAssistantReplayKey(relocatedHistoryKey, message)
				: undefined,
			profileId: input.profile?.id ?? "legacy-reasoning-content",
			carrier,
		});
		if (
			!entry &&
			typeof message.content === "string" &&
			message.content.trim() &&
			!message.name &&
			!message.tool_call_id
		) {
			const source = retained.prefix(messageIndex);
			if (source) {
				entry = input.store.lookupAssistant({
					...lookupScope,
					assistantMessageKey: buildOpenAIAssistantReplayKey(source.historyKey, message),
					readOnly: true,
				});
				if (
					localTarget &&
					entry &&
					!entry.conflictingReplayPayload &&
					(entry.observedWithoutReplayPayload || replayPayloadKey(entry, carrier))
				)
					retained.matchedTurn(messageIndex, source);
			}
		}
		if (!entry) {
			// A shorter history and matching text alone do not prove that a
			// retained reply was originally empty. Keep unknowns visible.
			missingAssistantMessageIndexes.push(messageIndex);
			return { ...message };
		}
		if (entry.conflictingReplayPayload) {
			conflictingAssistantMessageIndexes.push(messageIndex);
			return { ...message };
		}
		if (entry.observedWithoutReplayPayload) {
			emptyTurnIndexes.push(messageIndex);
			observedWithoutReplayPayloadCount++;
			return { ...message };
		}
		const payloadKey = replayPayloadKey(entry, carrier);
		if (!payloadKey) {
			missingAssistantMessageIndexes.push(messageIndex);
			return { ...message };
		}

		replayedCount++;
		if (carrier === "reasoning_details") {
			return {
				...message,
				reasoning_details: [...(entry.reasoningDetails ?? [])] as ProviderReasoningDetail[],
			};
		}
		return { ...message, reasoning_content: entry.reasoningContent };
	});

	return {
		...(capturePrefix ? { capturePrefix } : {}),
		...(current &&
			replayAllAssistantMessages && {
				continuation: continuation(input.messages, prefixes, capturePrefix ?? current),
			}),
		messages,
		allRequiredReasoningReplayed:
			missingCallIds.length === 0 &&
			conflictingCallIds.length === 0 &&
			missingAssistantMessageIndexes.length === 0 &&
			conflictingAssistantMessageIndexes.length === 0,
		hasAssistantToolCalls,
		hasAssistantMessagesRequiringReplay,
		replayedCount,
		emptyTurnIndexes,
		observedWithoutReplayPayloadCount,
		missingCallIds,
		conflictingCallIds,
		missingAssistantMessageIndexes,
		conflictingAssistantMessageIndexes,
	};
}

function cloneAnthropicBlock(block: AnthropicContentBlock): AnthropicContentBlock {
	if (block.type === "image") {
		return { ...block, source: { ...block.source } };
	}
	if (block.type === "tool_use") {
		return { ...block, input: { ...block.input } };
	}
	if (block.type === "tool_result" && Array.isArray(block.content)) {
		return { ...block, content: block.content.map((contentBlock) => ({ ...contentBlock })) };
	}
	return { ...block };
}

function isAnthropicToolUseBlock(block: AnthropicContentBlock): block is AnthropicToolUseBlock {
	return block.type === "tool_use";
}

function anthropicReplayBlocks(
	entry: ThinkingReplayEntry,
	legacyIndex: number
): readonly StoredAnthropicThinkingBlock[] | undefined {
	if (entry.anthropicBlocks?.length) {
		return entry.anthropicBlocks;
	}
	// Older tool records had one unindexed block immediately before tool_use.
	if (entry.reasoningContent) {
		return [
			{ index: legacyIndex, type: "thinking", thinking: entry.reasoningContent, signature: entry.reasoningSignature },
		];
	}
	if (entry.redactedThinkingData) {
		return [{ index: legacyIndex, type: "redacted_thinking", data: entry.redactedThinkingData }];
	}
	return undefined;
}

export function applyAnthropicThinkingReplay(input: {
	readonly signedContext?: Pick<AnthropicRequestBody, "tools" | "system" | "tool_choice">;
	readonly modelId: string;
	readonly profile?: ReasoningDialectProfile;
	readonly messages: readonly AnthropicMessage[];
	readonly store: ThinkingReplayStore;
	readonly replayScopeKey?: string;
	readonly allowAssistantLookup?: boolean;
}): ThinkingReplayPreflight<AnthropicMessage> {
	const missingCallIds: string[] = [];
	const conflictingCallIds: string[] = [];
	const missingAssistantMessageIndexes: number[] = [];
	const conflictingAssistantMessageIndexes: number[] = [];
	let hasAssistantToolCalls = false;
	let replayedCount = 0;
	let observedWithoutReplayPayloadCount = 0;
	const emptyTurnIndexes: number[] = [];
	const prefixes = new Map<number, ReplayPrefix>();
	const replayOrdinary =
		input.allowAssistantLookup !== false && input.profile?.replayScope === "all-assistant-messages";
	const signed = input.signedContext && signedMessagesPrefix(input.signedContext);
	const current =
		!signed && (replayOrdinary || needsToolHistory(input.replayScopeKey))
			? anthropicReplayPrefix(input.messages, prefixes)
			: undefined;
	const searchPrefix = signed
		? undefined
		: restoreSearchPrefixes(
				input.messages,
				prefixes,
				anthropicReplayPrefix,
				verifySearch(input, "anthropic_thinking_block")
			);
	const lookupScope = {
		modelId: input.modelId,
		replayScopeKey: input.replayScopeKey,
		profileId: input.profile?.id ?? "legacy-reasoning-content",
		carrier: "anthropic_thinking_block" as const,
	};

	const messages: AnthropicMessage[] = [];
	const retained = retainedHistory(
		replayOrdinary,
		input.store,
		lookupScope,
		input.messages,
		prefixes,
		(history, matched, cur) => messagesContinuation(signed ? messages : history, matched, cur, input.signedContext)
	);

	const restore = (message: AnthropicMessage, messageIndex: number): AnthropicMessage => {
		const clonedContent = Array.isArray(message.content) ? message.content.map(cloneAnthropicBlock) : message.content;
		const clonedMessage: AnthropicMessage = { ...message, content: clonedContent };
		if (message.role !== "assistant") {
			return clonedMessage;
		}
		const content: AnthropicContentBlock[] =
			typeof clonedContent === "string" ? [{ type: "text", text: clonedContent }] : clonedContent;
		const toolUses = content.filter(isAnthropicToolUseBlock);
		hasAssistantToolCalls ||= toolUses.length > 0;
		if (content.some((block) => block.type === "thinking" || block.type === "redacted_thinking")) {
			return clonedMessage;
		}
		if (toolUses.length === 0) {
			const prefix = prefixes.get(messageIndex);
			if (!replayOrdinary || !prefix || !content.length || content.some((block) => block.type !== "text")) {
				return clonedMessage;
			}
			const text = content.map((block) => (block.type === "text" ? block.text : "")).join("");
			let entry = input.store.lookupAssistant({
				...lookupScope,
				assistantMessageKey: buildOpenAIAssistantReplayKey(prefix.historyKey, { role: "assistant", content: text }),
				relocatedAssistantKey: prefix.relocatedHistoryKey
					? buildOpenAIAssistantReplayKey(prefix.relocatedHistoryKey, { role: "assistant", content: text })
					: undefined,
			});
			if (!entry && text.trim()) {
				const source = retained.prefix(messageIndex);
				if (source)
					entry = input.store.lookupAssistant({
						...lookupScope,
						assistantMessageKey: buildOpenAIAssistantReplayKey(source.historyKey, { role: "assistant", content: text }),
						readOnly: true,
					});
			}
			if (!entry) {
				missingAssistantMessageIndexes.push(messageIndex);
			} else if (entry.conflictingReplayPayload) {
				conflictingAssistantMessageIndexes.push(messageIndex);
			} else if (entry.observedWithoutReplayPayload) {
				emptyTurnIndexes.push(messageIndex);
				observedWithoutReplayPayloadCount++;
			} else {
				const restored = restoreAnthropicBlocks(content, anthropicReplayBlocks(entry, 0) ?? []);
				if (restored) {
					replayedCount++;
					return { ...clonedMessage, content: restored };
				}
				conflictingAssistantMessageIndexes.push(messageIndex);
			}
			return clonedMessage;
		}

		const firstToolIndex = content.findIndex(isAnthropicToolUseBlock);
		const payloads: (readonly StoredAnthropicThinkingBlock[] | undefined)[] = [];
		const prefix = prefixes.get(messageIndex);
		const textKey = toolAssistantTextKey(content.map((block) => (block.type === "text" ? block.text : "")).join(""));
		const keys = (prefix?: ReplayPrefix) =>
			toolUses.map((tool) => toolReplayKeys(input.replayScopeKey, prefix, tool.id, tool.name, tool.input));
		let entries = lookupToolGroup(input, lookupScope.carrier, keys(prefix), textKey);
		const source = entries.some(Boolean) ? undefined : retained.prefix(messageIndex);
		if (source) entries = lookupToolGroup(input, lookupScope.carrier, keys(source), textKey);
		for (const [index, tool] of toolUses.entries()) {
			if (!tool.id) {
				missingCallIds.push("<missing>");
				continue;
			}
			const entry = entries[index];
			const blocks = entry && anthropicReplayBlocks(entry, firstToolIndex);
			if (entry?.conflictingReplayPayload) {
				conflictingCallIds.push(tool.id);
			} else if (entry?.observedWithoutReplayPayload) {
				observedWithoutReplayPayloadCount++;
				payloads.push(undefined);
			} else if (!blocks) {
				missingCallIds.push(tool.id);
			} else {
				payloads.push(blocks);
			}
		}
		if (payloads.length !== toolUses.length) {
			return clonedMessage;
		}
		const first = payloads[0];
		if (payloads.some((blocks) => blocks !== first && JSON.stringify(blocks) !== JSON.stringify(first))) {
			conflictingCallIds.push(...toolUses.map((tool) => tool.id));
			return clonedMessage;
		}
		if (!first) {
			if (source) retained.matchedTurn(messageIndex, source);
			emptyTurnIndexes.push(messageIndex);
			return clonedMessage;
		}
		const restored = restoreAnthropicBlocks(content, first);
		if (!restored) {
			conflictingCallIds.push(...toolUses.map((tool) => tool.id));
			return clonedMessage;
		}
		if (source) retained.matchedTurn(messageIndex, source);
		replayedCount++;
		return { ...clonedMessage, content: restored };
	};
	input.messages.forEach((message, index) => {
		if (signed && message.role === "assistant") prefixes.set(index, signed.current());
		const replayed = restore(message, index);
		signed?.append(replayed);
		messages.push(replayed);
	});
	const capturePrefix = signed?.current() ?? searchPrefix;
	const effective = capturePrefix ?? current;

	return {
		...(capturePrefix ? { capturePrefix } : {}),
		...(effective &&
			replayOrdinary && {
				continuation: messagesContinuation(
					signed ? messages : input.messages,
					prefixes,
					effective,
					input.signedContext
				),
			}),
		messages,
		// Only tool calls require replay. Missing optional ordinary records must not block older conversations.
		allRequiredReasoningReplayed: missingCallIds.length === 0 && conflictingCallIds.length === 0,
		hasAssistantToolCalls,
		hasAssistantMessagesRequiringReplay: hasAssistantToolCalls,
		replayedCount,
		emptyTurnIndexes,
		observedWithoutReplayPayloadCount,
		missingCallIds,
		conflictingCallIds,
		missingAssistantMessageIndexes,
		conflictingAssistantMessageIndexes,
	};
}

export function decideThinkingReplayRequest(input: {
	readonly userOptedIntoRoundTrip: boolean;
	readonly replayRequiredByProfile?: boolean;
	readonly allowMissingReplay?: boolean;
	readonly resetThinkingHistoryOnReplayGap?: boolean;
	readonly preflight: ThinkingReplayPreflight<unknown>;
	readonly failureContext?: ThinkingReplayFailureContext;
}): ThinkingReplayRequestDecision {
	const shouldRoundTrip = input.userOptedIntoRoundTrip || input.replayRequiredByProfile === true;
	if (!shouldRoundTrip) {
		return { allowThinkingRoundTrip: false, failLocalReason: undefined };
	}
	const hasMissingReplay =
		input.preflight.missingCallIds.length > 0 || input.preflight.missingAssistantMessageIndexes.length > 0;
	const hasConflictingReplay =
		input.preflight.conflictingCallIds.length > 0 || input.preflight.conflictingAssistantMessageIndexes.length > 0;
	if (
		input.resetThinkingHistoryOnReplayGap &&
		input.preflight.hasAssistantMessagesRequiringReplay &&
		(hasMissingReplay || hasConflictingReplay)
	) {
		return {
			allowThinkingRoundTrip: true,
			failLocalReason: undefined,
			resetThinkingHistory: true,
			resetReason:
				hasMissingReplay && hasConflictingReplay ? "missing-and-conflict" : hasMissingReplay ? "missing" : "conflict",
		};
	}
	if (
		!input.allowMissingReplay &&
		!input.preflight.allRequiredReasoningReplayed &&
		input.preflight.hasAssistantMessagesRequiringReplay
	) {
		return {
			allowThinkingRoundTrip: false,
			failLocalReason: buildThinkingReplayMissError(input.preflight, input.failureContext),
		};
	}
	return { allowThinkingRoundTrip: true, failLocalReason: undefined };
}
