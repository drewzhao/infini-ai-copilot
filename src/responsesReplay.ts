import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { nativeReplay, type NativeOutputCodec } from "./nativeReplay";
import {
	canonicalResponsesMessage,
	isRecord,
	isResponsesOutput,
	responsesAssistant,
	type ResponsesOutputItem,
} from "./responses/codec";
import type { ThinkingReplayStore } from "./thinkingReplayStore";

const codec: NativeOutputCodec<ResponsesOutputItem> = {
	carrier: "responses_output",
	transport: "responses",
	protocol: "Responses",
	valid: isResponsesOutput,
	project: responsesAssistant,
	canonical: canonicalResponsesMessage,
	hasReasoning: (output) =>
		output.some(
			(o) =>
				o.type === "reasoning" &&
				((typeof o.encrypted_content === "string" && o.encrypted_content.length > 0) ||
					(Array.isArray(o.content) &&
						o.content.some(
							(part) =>
								isRecord(part) &&
								part.type === "reasoning_text" &&
								typeof part.text === "string" &&
								part.text.trim().length > 0
						)))
		),
};

export function responsesReplay(
	store: ThinkingReplayStore,
	messages: readonly OpenAIChatMessage[],
	modelId: string,
	profileId: string,
	replayScopeKey: string | undefined,
	enabled: boolean
) {
	return nativeReplay(codec, store, messages, modelId, profileId, replayScopeKey, enabled);
}
