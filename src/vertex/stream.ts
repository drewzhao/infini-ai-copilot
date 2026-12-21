import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { readSseEvents } from "../sse";
import type { TokenUsage } from "../usageMetrics";
import { StreamParseError } from "../utils";
import { isModelPart } from "./codec";
import { vertexUsage } from "./vertexOptions";
import type { VertexModelPart, VertexStreamChunk } from "./vertexTypes";

export interface LongDecode {
	maxOutputTokens: number;
	retries: number;
	// An absent token restarts a stream interrupted before its first checkpoint.
	resume: (continuationToken?: string, interrupted?: boolean) => Promise<ReadableStream<Uint8Array>>;
}

// Within one REST stream counters are cumulative. Different requests are
// separately billed. Never present an incomplete cache count as a measured hit.
function sumUsage(hops: (TokenUsage | undefined)[]): TokenUsage | undefined {
	if (!hops.every((hop) => hop !== undefined)) return;
	return hops.reduce((sum, hop) => ({
		inputTokens: sum.inputTokens + hop.inputTokens,
		outputTokens: sum.outputTokens + hop.outputTokens,
		...(sum.cachedTokens !== undefined && hop.cachedTokens !== undefined
			? { cachedTokens: sum.cachedTokens + hop.cachedTokens }
			: {}),
	}));
}

function parseChunk(data: string): VertexStreamChunk {
	let chunk: VertexStreamChunk;
	try {
		chunk = JSON.parse(data);
	} catch {
		throw new StreamParseError("Invalid Gemini SSE data.");
	}
	if (
		!chunk ||
		typeof chunk !== "object" ||
		Array.isArray(chunk) ||
		chunk.error ||
		chunk.promptFeedback?.blockReason ||
		(chunk.candidates !== undefined && (!Array.isArray(chunk.candidates) || chunk.candidates.length > 1))
	)
		throw new StreamParseError("Gemini rejected the request or returned an invalid stream.");
	return chunk;
}

// Only a transport read failure is recoverable. A blocked or malformed
// response, or an exception in the progress consumer, must not start a retry.
async function* events(body: ReadableStream<Uint8Array>, token: vscode.CancellationToken, recover: boolean) {
	try {
		yield* readSseEvents(body, token);
	} catch (error) {
		if (!recover || token.isCancellationRequested) throw error;
	}
}

/** https://ai.google.dev/gemini-api/docs/long-decode?generate-content=true
 * Keep the token in this invocation only. A checkpoint commits its preceding
 * parts. An interrupted hop can then discard just its uncommitted suffix.
 */
export async function readVertexStream(
	body: ReadableStream<Uint8Array>,
	token: vscode.CancellationToken,
	emit: (part: VertexModelPart) => void,
	firstToken: () => void,
	long?: LongDecode
) {
	let checkpoint: string | undefined;
	const seen = new Set<string>();
	const usage: (TokenUsage | undefined)[] = [];
	let modelVersion: string | undefined;
	let retries = long?.retries ?? 0;
	// Bound requests even for a misbehaving service returning fresh tokens forever.
	let continuations = long ? Math.ceil(long.maxOutputTokens / 32_768) - 1 : 0;
	for (;;) {
		const pending: VertexModelPart[] = [];
		const flush = () => {
			for (const part of pending) {
				if (token.isCancellationRequested) throw new vscode.CancellationError();
				emit(part);
			}
			pending.length = 0;
		};
		let finish: string | undefined;
		let terminalToken: string | undefined;
		let checkpointUsage: TokenUsage | undefined;
		let receivedCheckpoint = false;
		const counters: Partial<VertexStreamChunk["usageMetadata"]> = {};
		try {
			for await (const event of events(body, token, retries > 0)) {
				if (token.isCancellationRequested) throw new vscode.CancellationError();
				const data = event.data.trim();
				if (!data || data === "[DONE]") continue;
				const chunk = parseChunk(data);
				if (chunk.modelVersion) modelVersion = chunk.modelVersion;
				if (chunk.usageMetadata) Object.assign(counters, chunk.usageMetadata);
				const candidate = chunk.candidates?.[0];
				if (!candidate) continue;
				if (finish && (candidate.finishReason || candidate.content?.parts?.length || candidate.continuationToken))
					throw new StreamParseError("Unexpected Gemini content after finish.");
				for (const part of candidate.content?.parts ?? []) {
					if (!isModelPart(part)) throw new StreamParseError("Invalid Gemini response part.");
					if ("text" in part && part.text === "" && !part.thoughtSignature) continue;
					firstToken();
					if (long) pending.push(part);
					else emit(part);
				}
				if (candidate.finishReason) finish = candidate.finishReason;
				if (long && candidate.continuationToken !== undefined) {
					const next = candidate.continuationToken;
					if (typeof next !== "string" || !next.trim())
						throw new StreamParseError("Invalid or repeated Gemini continuation token.");
					// Retain only the latest opaque token. Older ones can be large.
					const fingerprint = createHash("sha256").update(next).digest("hex");
					if (seen.has(fingerprint)) throw new StreamParseError("Invalid or repeated Gemini continuation token.");
					seen.add(fingerprint);
					checkpoint = next;
					if (finish === "CONTINUATION") terminalToken = next;
					if (!finish) {
						receivedCheckpoint = true;
						checkpointUsage = chunk.usageMetadata ? vertexUsage(counters) : undefined;
						flush();
					}
				}
			}
		} catch (error) {
			await body.cancel().catch(() => {});
			if (token.isCancellationRequested) throw new vscode.CancellationError();
			throw error;
		}
		if (token.isCancellationRequested) throw new vscode.CancellationError();
		// Only the part through the last checkpoint is billed on a dropped
		// stream. A partial counter after the checkpoint includes discarded text.
		if (finish) usage.push(vertexUsage(counters));
		else if (receivedCheckpoint) usage.push(checkpointUsage);
		if (finish === "STOP" || finish === "MAX_TOKENS") {
			flush();
			return { finish, usage: sumUsage(usage), modelVersion };
		}
		if (!long) throw new StreamParseError("Gemini stream ended without a successful finish reason.");
		if (finish === "CONTINUATION") {
			if (!terminalToken || continuations-- <= 0)
				throw new StreamParseError("Missing Gemini continuation token or continuation limit reached.");
			flush();
		} else if (finish || retries-- <= 0) {
			throw new StreamParseError("Gemini stream ended without a successful finish reason.");
		}
		if (token.isCancellationRequested) throw new vscode.CancellationError();
		body = await long.resume(checkpoint, finish !== "CONTINUATION");
	}
}
