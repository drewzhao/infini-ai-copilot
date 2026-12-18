import type { OpenAIChatMessage } from "./openai/openaiTypes";
import {
	buildOpenAIAssistantReplayKey,
	needsToolHistory,
	openAIReplayPrefix,
	type ReplayPrefix,
} from "./replayFingerprint";
import {
	canonicalResponsesMessage,
	isResponsesOutput,
	responsesAssistant,
	type ResponsesOutputItem,
} from "./responses/codec";
import type { ReplaySnapshot } from "./replayDiagnostics";
import { restoreSearchPrefixes } from "./toolSearchReplay";
import type { ThinkingReplayStore } from "./thinkingReplayStore";

// Index the whole assistant turn, including parallel calls, by its canonical visible
// projection. Only the authenticated local store receives the original output.
export function responsesReplay(
	store: ThinkingReplayStore,
	messages: readonly OpenAIChatMessage[],
	modelId: string,
	profileId: string,
	replayScopeKey: string | undefined,
	enabled: boolean
) {
	const prefixes = new Map<number, ReplayPrefix>();
	const current = openAIReplayPrefix(messages, prefixes);
	const identity = { modelId, profileId, replayScopeKey, carrier: "responses_output" as const };
	const ordinary = { eligible: 0, included: 0 },
		tools = { eligible: 0, included: 0 };
	let conflict = false,
		empty = 0;
	function matchOutput(assistant: OpenAIChatMessage, prefix: ReplayPrefix, verifyingSearch = false) {
		const digest = buildOpenAIAssistantReplayKey("", assistant);
		const key = (history: string) => buildOpenAIAssistantReplayKey(history, { role: "assistant", content: digest });
		const relocatedAssistantKey = prefix.relocatedHistoryKey && key(prefix.relocatedHistoryKey);
		const saved = store.lookupAssistant({
			...identity,
			assistantMessageKey: key(prefix.historyKey),
			relocatedAssistantKey,
			readOnly: verifyingSearch,
		});
		if (saved?.conflictingReplayPayload) {
			if (!verifyingSearch) conflict = true;
			return;
		}
		if (verifyingSearch && (!relocatedAssistantKey || saved?.relocatedAssistantKey !== relocatedAssistantKey)) return;
		const output = saved?.reasoningDetails;
		if (isResponsesOutput(output) && buildOpenAIAssistantReplayKey("", responsesAssistant(output)) === digest)
			return output;
	}

	// Responses records one complete assistant projection per turn. Verify that
	// exact group without counting a lookup or learning a candidate inventory.
	const capture =
		enabled && needsToolHistory(replayScopeKey) && !replayScopeKey?.startsWith("unidentified:")
			? restoreSearchPrefixes(
					messages,
					prefixes,
					openAIReplayPrefix,
					(prefix, _group, index) => !!matchOutput(canonicalResponsesMessage(messages[index]), prefix, true)
				)
			: undefined;

	function lookup(assistant: OpenAIChatMessage, index: number): readonly ResponsesOutputItem[] | undefined {
		const prefix = prefixes.get(index);
		const bucket = assistant.tool_calls?.length ? tools : ordinary;
		bucket.eligible++;
		if (!enabled || !replayScopeKey || !prefix) return;
		const output = matchOutput(assistant, prefix);
		if (!output) return;
		if (
			output.some(
				(o) => o.type === "reasoning" && typeof o.encrypted_content === "string" && o.encrypted_content.length
			)
		) {
			bucket.included++;
		} else {
			bucket.eligible--;
			empty++;
		}
		return output;
	}
	const turn =
		enabled && replayScopeKey
			? store.beginTurn({
					...identity,
					...(capture ?? current),
					transport: "responses",
					captureAssistantMessages: true,
				})
			: undefined;
	return {
		lookup,
		async commit(output: ResponsesOutputItem[]) {
			if (!turn || !isResponsesOutput(output)) return;
			const assistant = responsesAssistant(output);
			store.appendAssistantContent(turn.turnId, buildOpenAIAssistantReplayKey("", assistant));
			store.appendReasoningDetails(turn.turnId, output);
			await store.commit(turn.turnId);
		},
		abort() {
			if (turn) store.abort(turn.turnId);
		},
		snapshot(): ReplaySnapshot {
			const included = ordinary.included + tools.included;
			const eligible = ordinary.eligible + tools.eligible;
			return {
				protocol: "Responses",
				model: /^[a-zA-Z0-9_./:+-]{1,128}$/.test(modelId) && !/^sk-/i.test(modelId) ? modelId : "…",
				createdAt: Date.now(),
				delivery: "sending",
				thinking: "automatic",
				coverage: !enabled
					? "disabled"
					: conflict
						? "conflict"
						: !eligible
							? "none"
							: included === eligible
								? "complete"
								: included
									? "partial"
									: "missing",
				ordinary: { ...ordinary },
				tools: { ...tools },
				empty,
				identified: !!replayScopeKey,
			};
		},
	};
}
