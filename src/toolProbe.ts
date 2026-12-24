import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { AnthropicApi } from "./anthropic/anthropicApi";
import type { AnthropicContentBlock } from "./anthropic/anthropicTypes";
import { restoreAnthropicBlocks } from "./anthropicReplay";
import { resolveReplayControls, type ResolvedModelPolicy } from "./modelPolicy";
import { OpenaiApi } from "./openai/openaiApi";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import type { RequestRun } from "./requestDiagnostics";
import { buildResponsesRequest, processResponsesStream } from "./responses/responsesApi";
import { observeSse } from "./sse";
import { ThinkingReplayStore } from "./thinkingReplayStore";
import { fetchWithCancellationAndTimeout, HttpError, ProviderProtocolError, readHttpErrorResponse } from "./utils";
import { vertexCodec, vertexContents } from "./vertex/codec";
import { GeminiSignatureError, VertexApi } from "./vertex/vertexApi";
import { isNativeGeminiModel } from "./vertex/vertexOptions";

const tool = {
	name: "genstudio_probe",
	description: "Return a test code. Use this once, then give the user the exact code.",
	inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const prompt = "Call genstudio_probe exactly once with no arguments. Reply only with the exact code it returns.";
const user: OpenAIChatMessage = { role: "user", content: prompt };

export class ToolProbeError extends ProviderProtocolError {
	constructor(readonly failure: "call" | "result" | "signature") {
		super("Invalid test tool " + failure);
		this.name = "ToolProbeError";
	}
}

function firstRequest(policy: ResolvedModelPolicy): object {
	const {
		id: model,
		route: { transport },
		reasoningSupported,
	} = policy;
	const maxOutputTokens = Math.min(1024, policy.budget.maxOutputTokens);
	const options = {
		tools: [tool],
		toolMode: vscode.LanguageModelChatToolMode.Auto,
		modelConfiguration: { maxOutputTokens },
	};
	switch (transport) {
		case "responses":
			return buildResponsesRequest({ model, messages: [user], options, maxOutputTokens, reasoningSupported });
		case "vertex":
			return new VertexApi().prepareRequestBody(
				vertexContents([user]),
				undefined,
				options,
				maxOutputTokens,
				reasoningSupported === false ? "" : model
			);
		case "anthropic": {
			const { disabled, defaultRequestThinkingMode } = resolveReplayControls(policy);
			// Leave room for a tool call in addition to the 1,024-token thinking budget.
			const limit =
				!disabled && defaultRequestThinkingMode === "enabled"
					? Math.min(2048, policy.budget.maxOutputTokens)
					: maxOutputTokens;
			const messagesOptions = {
				...options,
				modelConfiguration: { maxOutputTokens: limit, ...(disabled && { thinkingMode: "disabled" }) },
			};
			return new AnthropicApi().prepareRequestBody(
				{ model, stream: true, messages: [user] },
				undefined,
				messagesOptions,
				limit,
				policy.profile
			);
		}
		case "openai": {
			const { enabled, thinkingMode } = resolveReplayControls(policy);
			return new OpenaiApi().prepareRequestBody(
				{ model, stream: true, messages: [user] },
				undefined,
				options,
				enabled,
				maxOutputTokens,
				{ profile: policy.profile, thinkingMode }
			);
		}
	}
}

// Only this in-memory collector sees parser output. Never invoke a VS Code tool,
// forward progress to the chat, or persist these synthetic turns in the user's store.
class Collector implements vscode.Progress<vscode.LanguageModelResponsePart> {
	private readonly calls: vscode.LanguageModelToolCallPart[] = [];
	text = "";

	report(part: vscode.LanguageModelResponsePart) {
		if (part instanceof vscode.LanguageModelToolCallPart) this.calls.push(part);
		if (part instanceof vscode.LanguageModelTextPart) this.text += part.value;
	}

	singleCall() {
		const [call] = this.calls;
		if (
			this.calls.length !== 1 ||
			call.name !== tool.name ||
			!call.callId.trim() ||
			!call.input ||
			Array.isArray(call.input) ||
			Object.keys(call.input).length
		)
			throw new ToolProbeError("call");
		return call.callId;
	}

	verifyReply(code: string) {
		if (this.calls.length || this.text.trim() !== code) throw new ToolProbeError("result");
	}
}

async function parseReply(
	policy: ResolvedModelPolicy,
	body: object,
	stream: ReadableStream<Uint8Array>,
	token: vscode.CancellationToken,
	code: string,
	first: boolean,
	run: RequestRun
): Promise<object | undefined> {
	const {
		id: modelId,
		profile,
		route: { transport },
	} = policy;
	const progress = new Collector();
	if (transport === "responses") {
		const result = await processResponsesStream(stream, progress, token, { ...body });
		if (!first) {
			progress.verifyReply(code);
			return;
		}
		const callId = progress.singleCall();
		return {
			...body,
			input: [user, ...result.output, { type: "function_call_output", call_id: callId, output: code }],
		};
	}
	if (transport === "vertex") {
		const api = new VertexApi();
		const requireSignature = policy.reasoningSupported !== false && isNativeGeminiModel(modelId);
		try {
			await api.processStreamingResponse(stream, progress, token, requireSignature);
		} finally {
			run.parsedGemini(api.output);
		}
		if (!api.responseComplete) throw new ToolProbeError(first ? "call" : "result");
		if (!first) {
			progress.verifyReply(code);
			return;
		}
		const callId = progress.singleCall();
		const messages: OpenAIChatMessage[] = [
			user,
			vertexCodec.project(api.output),
			{ role: "tool", tool_call_id: callId, content: code },
		];
		return { ...body, ...vertexContents(messages, () => api.output, requireSignature) };
	}

	const store = new ThinkingReplayStore();
	const carrier =
		transport === "anthropic"
			? "anthropic_thinking_block"
			: profile.replayCarrier === "reasoning_details"
				? "reasoning_details"
				: "reasoning_content";
	const capture = {
		thinkingReplayStore: store,
		pendingThinkingTurn: store.beginTurn({
			modelId,
			profileId: profile.id,
			transport,
			carrier,
			allowsMissingReplayPayload: true,
		}),
		emitThinkingParts: false,
	};
	const api =
		transport === "anthropic"
			? new AnthropicApi({ ...capture, requireSignedThinking: profile.replayRisk === "anthropic-signed-best-effort" })
			: new OpenaiApi({ ...capture, replayCarrier: carrier });
	// Chat and Messages may generate local IDs when a call lacks a wire ID.
	// A simulated success requires an actual provider call and its original ID.
	await api.processStreamingResponse(stream, progress, token);
	const wire = run.wire;
	const finish = transport === "anthropic" ? (first ? "tool_use" : "end_turn") : first ? "tool_calls" : "stop";
	if (
		!api.responseComplete ||
		!wire ||
		(wire.finishReason && wire.finishReason !== finish) ||
		(first ? wire.calls !== 1 || !wire.hasToolCallId : wire.calls !== 0)
	)
		throw new ToolProbeError(first ? "call" : "result");
	if (!first) {
		progress.verifyReply(code);
		return;
	}
	const id = progress.singleCall();
	const saved = store.lookup(modelId, id);
	if (!saved) throw new ToolProbeError("call");
	const { name } = tool;
	if (transport === "anthropic") {
		const visible: AnthropicContentBlock[] = [];
		if (progress.text) visible.push({ type: "text", text: progress.text });
		visible.push({ type: "tool_use", id, name, input: {} });
		const content =
			resolveReplayControls(policy).enabled && saved.anthropicBlocks
				? restoreAnthropicBlocks(visible, saved.anthropicBlocks)
				: visible;
		if (!content) throw new ToolProbeError("call");
		return {
			...body,
			messages: [
				user,
				{ role: "assistant", content },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: code }] },
			],
		};
	}
	return {
		...body,
		messages: [
			user,
			{
				role: "assistant",
				content: progress.text,
				...(resolveReplayControls(policy).enabled && {
					reasoning_content: saved.reasoningContent,
					reasoning_details: saved.reasoningDetails,
				}),
				tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
			},
			{ role: "tool", tool_call_id: id, content: code },
		],
	};
}

/** Each confirmed test sends at most one call request and one result request. */
export async function runToolProbe(
	policy: ResolvedModelPolicy,
	url: string,
	headers: Record<string, string>,
	token: vscode.CancellationToken,
	run: RequestRun
): Promise<number> {
	// Never include this challenge in the first prompt or tool schema.
	const code = randomBytes(8).toString("hex");
	if (policy.route.transport === "openai" || policy.route.transport === "anthropic")
		run.thinking(resolveReplayControls(policy).diagnostic);
	let body = firstRequest(policy);
	for (const first of [true, false]) {
		if (token.isCancellationRequested) throw new vscode.CancellationError();
		run.begin(first ? "tool_call" : "tool_result");
		const result = await fetchWithCancellationAndTimeout(
			url,
			{ method: "POST", redirect: "error", headers, body: JSON.stringify(body) },
			token,
			policy.route.transport === "vertex" ? 60_000 : 30_000,
			async (response) => {
				try {
					const metrics = run.headers(response.status, response.headers);
					if (response.status === 429) throw await readHttpErrorResponse(response, true);
					if (!response.ok) return response.status;
					if (!response.body) throw new ToolProbeError(first ? "call" : "result");
					if (metrics) observeSse(response.body, metrics);
					const next = await parseReply(policy, body, response.body, token, code, first, run);
					return next ?? response.status;
				} catch (error) {
					if (error instanceof HttpError || error instanceof ToolProbeError) throw error;
					if (first && error instanceof GeminiSignatureError) throw new ToolProbeError("signature");
					throw new ToolProbeError(first ? "call" : "result");
				} finally {
					await response.body?.cancel().catch(() => {});
				}
			}
		);
		if (typeof result === "number") return result;
		body = result;
	}
	throw new ToolProbeError("result");
}
