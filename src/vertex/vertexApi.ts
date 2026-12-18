import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { CommonApi } from "../commonApi";
import { applyVertexModelConfiguration, resolveGenStudioModelConfiguration } from "../modelConfiguration";
import { OpenaiApi } from "../openai/openaiApi";
import { readSseEvents } from "../sse";
import type { GenStudioModelInfo } from "../types";
import { convertToolsToOpenAI, StreamParseError } from "../utils";
import { isModelPart, vertexCodec, vertexContents, vertexHistory } from "./codec";
import { vertexUsage } from "./vertexOptions";
import type { VertexOutput, VertexRequestBody, VertexStreamChunk } from "./vertexTypes";

export class VertexApi extends CommonApi {
	private systemInstruction?: VertexRequestBody["systemInstruction"];
	readonly output: VertexOutput[] = [];

	// Reuse the host's visible history projection for local fingerprints only.
	// The network body is always native Gemini GenerateContent.
	visibleHistory(messages: readonly vscode.LanguageModelChatRequestMessage[]) {
		return vertexHistory(new OpenaiApi().convertMessages(messages, { includeReasoningInRequest: false }));
	}

	convertMessages(messages: readonly vscode.LanguageModelChatRequestMessage[]) {
		const { systemInstruction, contents } = vertexContents(this.visibleHistory(messages));
		this.systemInstruction = systemInstruction;
		return contents;
	}

	prepareRequestBody(
		body: VertexRequestBody,
		model: GenStudioModelInfo | undefined,
		options: vscode.ProvideLanguageModelChatResponseOptions,
		maxOutputTokens?: number,
		modelId: string | undefined = model?.id
	): VertexRequestBody {
		if (this.systemInstruction) body.systemInstruction = this.systemInstruction;
		const { tools, tool_choice } = convertToolsToOpenAI(options, "required-string", true);
		if (tools?.length) {
			// Copilot supplies JSON Schema, including nested additionalProperties.
			// Gemini's narrower parameters field rejects these declarations.
			const functionDeclarations = tools.map(({ function: { name, description, parameters } }) => ({
				name,
				description,
				parametersJsonSchema: parameters,
			}));
			body.tools = [{ functionDeclarations }];
			body.toolConfig = { functionCallingConfig: { mode: tool_choice === "required" ? "ANY" : "AUTO" } };
		}
		applyVertexModelConfiguration(body, resolveGenStudioModelConfiguration(options, { maxOutputTokens }), modelId);
		return body;
	}

	async processStreamingResponse(
		responseBody: ReadableStream<Uint8Array>,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
		requireSignature = false
	): Promise<void> {
		let finish: string | undefined;
		let usage: Partial<VertexStreamChunk["usageMetadata"]> = {};
		try {
			for await (const event of readSseEvents(responseBody, token)) {
				const data = event.data.trim();
				if (!data || data === "[DONE]") continue;
				let chunk: VertexStreamChunk;
				try {
					chunk = JSON.parse(data);
				} catch {
					throw new StreamParseError("Invalid Gemini SSE data.");
				}
				if (!chunk || chunk.error || chunk.promptFeedback?.blockReason || (chunk.candidates?.length ?? 0) > 1)
					throw new StreamParseError("Gemini rejected the request or returned an invalid stream.");
				if (chunk.modelVersion) this.lastResponseModel = chunk.modelVersion;
				if (chunk.usageMetadata) {
					usage = { ...usage, ...chunk.usageMetadata };
					this.lastUsage = vertexUsage(usage) ?? this.lastUsage;
				}
				const candidate = chunk.candidates?.[0];
				if (!candidate) continue;
				if (finish && (candidate.finishReason || candidate.content?.parts?.length))
					throw new StreamParseError("Unexpected Gemini content after finish.");
				for (const part of candidate.content?.parts ?? []) {
					if (!isModelPart(part)) throw new StreamParseError("Invalid Gemini response part.");
					// Some streams append a content-free delimiter after a tool call.
					// Replaying it as a Part can fail oneof validation. A signed
					// empty part, on the other hand, carries real protocol state.
					if ("text" in part && part.text === "" && !part.thoughtSignature) continue;
					this.firstToken();
					if ("text" in part && part.thought) {
						if (part.text) this.bufferThinkingContent(part.text, progress);
						// Unsigned thought summaries are for display only.
						if (part.thoughtSignature) this.output.push({ part });
						continue;
					}
					this.reportEndThinking();
					if ("functionCall" in part) {
						// A local handle is unique even when two tools have the same
						// name, arguments or a provider ID reused in a later turn.
						this.output.push({ part, callId: "gemini_" + randomUUID() });
					} else {
						this.output.push({ part });
						if ("text" in part && part.text) progress.report(new vscode.LanguageModelTextPart(part.text));
					}
				}
				if (candidate.finishReason) finish = candidate.finishReason;
			}
			if (token.isCancellationRequested) throw new vscode.CancellationError();
			if (finish !== "STOP" && finish !== "MAX_TOKENS")
				throw new StreamParseError("Gemini stream ended without a successful finish reason.");
			if (!vertexCodec.valid(this.output)) throw new StreamParseError("Empty or invalid Gemini response.");
			const firstCall = this.output.find((o) => "functionCall" in o.part);
			if (requireSignature && firstCall && !firstCall.part.thoughtSignature)
				throw new StreamParseError("Gemini returned a tool call without its required signature. No tools were run.");
			// Never execute a tool from a truncated, blocked or malformed stream.
			for (const { part, callId } of this.output) {
				if ("functionCall" in part && callId) {
					if (finish !== "STOP") throw new StreamParseError("Incomplete Gemini tool call.");
					progress.report(
						new vscode.LanguageModelToolCallPart(callId, part.functionCall.name, part.functionCall.args ?? {})
					);
				}
			}
			this.completed = finish === "STOP";
		} finally {
			this.reportEndThinking();
		}
	}
}
