import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { CommonApi } from "../commonApi";
import { applyVertexModelConfiguration, resolveGenStudioModelConfiguration } from "../modelConfiguration";
import { readVertexStream, type LongDecode } from "./stream";
import type { GenStudioModelInfo } from "../types";
import { convertToolsToOpenAI, StreamParseError } from "../utils";
import { validateGeminiRequest, vertexCodec, vertexContents } from "./codec";
import { projectGeminiHistory } from "./input";
import type { VertexOutput, VertexRequestBody, VertexModelPart } from "./vertexTypes";

// Only a completed generation is eligible for the single signature retry.
export class GeminiSignatureError extends StreamParseError {
	constructor(readonly elsewhere: boolean) {
		super("Gemini returned a tool call without its required signature. No tools were run.");
		this.name = "GeminiSignatureError";
	}
}

export class VertexApi extends CommonApi {
	private systemInstruction?: VertexRequestBody["systemInstruction"];
	readonly output: VertexOutput[] = [];

	visibleHistory(messages: readonly vscode.LanguageModelChatRequestMessage[], allowImages = true) {
		return projectGeminiHistory(messages, allowImages);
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
		validateGeminiRequest(body);
		applyVertexModelConfiguration(body, resolveGenStudioModelConfiguration(options, { maxOutputTokens }), modelId);
		return body;
	}

	private acceptPart(part: VertexModelPart, progress: vscode.Progress<vscode.LanguageModelResponsePart>) {
		if ("text" in part && part.thought) {
			if (part.text) this.bufferThinkingContent(part.text, progress);
			// Unsigned thought summaries are for display only.
			if (part.thoughtSignature) this.output.push({ part });
			return;
		}
		this.reportEndThinking();
		if ("functionCall" in part) {
			// A local handle is unique even if the provider reuses an ID.
			this.output.push({ part, callId: "gemini_" + randomUUID() });
		} else {
			this.output.push({ part });
			if ("text" in part && part.text) progress.report(new vscode.LanguageModelTextPart(part.text));
		}
	}

	async processStreamingResponse(
		responseBody: ReadableStream<Uint8Array>,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
		requireSignature = false,
		long?: LongDecode
	): Promise<void> {
		try {
			const { finish, usage, modelVersion } = await readVertexStream(
				responseBody,
				token,
				(part) => this.acceptPart(part, progress),
				() => this.firstToken(),
				long
			);
			this.lastUsage = usage;
			this.lastResponseModel = modelVersion;
			if (token.isCancellationRequested) throw new vscode.CancellationError();
			if (!vertexCodec.valid(this.output)) {
				if (finish === "MAX_TOKENS")
					throw new StreamParseError(
						"Gemini reached its output limit before answering. Lower the reasoning effort or raise the output limit."
					);
				throw new StreamParseError("Empty or invalid Gemini response.");
			}
			const firstCall = this.output.find((o) => "functionCall" in o.part);
			if (firstCall && finish !== "STOP") throw new StreamParseError("Incomplete Gemini tool call.");
			if (requireSignature && firstCall && !firstCall.part.thoughtSignature)
				throw new GeminiSignatureError(this.output.some(({ part }) => !!part.thoughtSignature));
			// Never execute a tool from a truncated, blocked or malformed stream.
			for (const { part, callId } of this.output) {
				if (token.isCancellationRequested) throw new vscode.CancellationError();
				if ("functionCall" in part && callId) {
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
