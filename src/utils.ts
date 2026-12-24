import { formatGatewayTraceContext } from "./gatewayTrace";
export { formatGatewayTraceContext };
import { defaultProfile } from "./providerProfile";
import { getGenStudioConfiguration } from "./brandConfiguration";
import * as vscode from "vscode";
import { RetryConfig } from "./types";
import type { TransportDecision } from "./requestDiagnostics";
import {
	attemptLimit,
	DEFAULT_ATTEMPTS,
	exhaustedQuota,
	INITIAL_DELAY_MS,
	retryHint,
	transportPolicy,
	type WaitSource,
} from "./transportRetry";
import { OpenAIFunctionToolDef } from "./openai/openaiTypes";
import { normalizeGenStudioModelsResponse, type NormalizedGenStudioModelsResponse } from "./modelDiscovery";
import type { RequiredToolChoiceControl } from "./reasoningDialect";

export type GenStudioLogger = vscode.OutputChannel | vscode.LogOutputChannel;

export class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly statusText: string,
		readonly body: string,
		readonly retryAfterMs?: number,
		readonly traceContext?: string,
		readonly retrySource?: WaitSource,
		readonly quota = exhaustedQuota(status, body)
	) {
		super(`HTTP ${status} ${statusText}${body ? `: ${body}` : ""}${traceContext ? ` [${traceContext}]` : ""}`);
		this.name = "HttpError";
	}
}

export class RateLimitError extends HttpError {
	constructor(
		statusText: string,
		body: string,
		retryAfterMs?: number,
		traceContext?: string,
		source?: WaitSource,
		quota?: boolean
	) {
		super(429, statusText, body, retryAfterMs, traceContext, source, quota);
		this.name = "RateLimitError";
	}
}

export class NetworkError extends Error {
	constructor(
		message: string,
		readonly originalError?: unknown
	) {
		super(message);
		this.name = "NetworkError";
	}
}

export class RequestTimeoutError extends Error {
	constructor(
		message: string,
		readonly timeoutMs: number
	) {
		super(message);
		this.name = "RequestTimeoutError";
	}
}

export class ProviderProtocolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProviderProtocolError";
	}
}

export class StreamParseError extends ProviderProtocolError {
	constructor(message: string) {
		super(message);
		this.name = "StreamParseError";
	}
}

function hasLogMethod(
	logger: GenStudioLogger,
	method: "trace" | "debug" | "info" | "warn" | "error"
): logger is vscode.LogOutputChannel {
	return method in logger && typeof (logger as unknown as Record<string, unknown>)[method] === "function";
}

export function logTrace(logger: GenStudioLogger | undefined, message: string): void {
	if (!logger) return;
	if (hasLogMethod(logger, "trace")) logger.trace(message);
	else logger.appendLine(message);
}

export function logDebug(logger: GenStudioLogger | undefined, message: string): void {
	if (!logger) return;
	if (hasLogMethod(logger, "debug")) logger.debug(message);
	else logger.appendLine(message);
}

export function logInfo(logger: GenStudioLogger | undefined, message: string): void {
	if (!logger) return;
	if (hasLogMethod(logger, "info")) logger.info(message);
	else logger.appendLine(message);
}

export function logWarn(logger: GenStudioLogger | undefined, message: string): void {
	if (!logger) return;
	if (hasLogMethod(logger, "warn")) logger.warn(message);
	else logger.appendLine(message);
}

export function logError(logger: GenStudioLogger | undefined, message: string): void {
	if (!logger) return;
	if (hasLogMethod(logger, "error")) logger.error(message);
	else logger.appendLine(message);
}

export function sanitizeForLog(value: string, maxLength = 800): string {
	return value
		.replace(/(authorization|x-api-key)(["':\s]+)(bearer\s+)?[^\s"',}]+/gi, "$1$2[REDACTED]")
		.replace(/(api[_-]?key|token|secret)(["':\s]+)[^\s"',}]+/gi, "$1$2[REDACTED]")
		.slice(0, maxLength);
}

function endpointForLog(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.host}${parsed.pathname}`;
	} catch {
		return sanitizeForLog(url, 160);
	}
}

export async function readHttpErrorResponse(response: Response, omitBody = false): Promise<HttpError> {
	let body = "";
	let quota = response.status === 402;
	try {
		if (omitBody && response.status !== 429) await response.body?.cancel();
		else {
			const raw = await response.text();
			quota = exhaustedQuota(response.status, raw);
			if (!omitBody) body = sanitizeForLog(raw);
		}
	} catch {
		body = "";
	}
	const wait = retryHint(response.headers);
	const traceContext = formatGatewayTraceContext(response.headers);
	const statusText = omitBody ? "Request failed" : response.statusText;
	if (response.status === 429) {
		return new RateLimitError(statusText, body, wait?.ms, traceContext || undefined, wait?.source, quota);
	}
	return new HttpError(response.status, statusText, body, wait?.ms, traceContext || undefined, wait?.source, quota);
}

export async function cancellableDelay(ms: number, token: vscode.CancellationToken): Promise<void> {
	if (ms <= 0) {
		return;
	}
	if (token.isCancellationRequested) {
		throw new vscode.CancellationError();
	}
	await new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => {
			disposable.dispose();
			resolve();
		}, ms);
		const disposable = token.onCancellationRequested(() => {
			clearTimeout(timeout);
			disposable.dispose();
			reject(new vscode.CancellationError());
		});
	});
}

export async function fetchWithCancellation(
	input: RequestInfo | URL,
	init: RequestInit,
	token: vscode.CancellationToken
): Promise<Response> {
	if (token.isCancellationRequested) {
		throw new vscode.CancellationError();
	}
	const controller = new AbortController();
	const disposable = token.onCancellationRequested(() => controller.abort());
	try {
		return await fetch(input, { ...init, signal: controller.signal });
	} catch (err) {
		if (token.isCancellationRequested || (err instanceof Error && err.name === "AbortError")) {
			throw new vscode.CancellationError();
		}
		const message = err instanceof Error ? err.message : String(err);
		throw new NetworkError(message, err);
	} finally {
		disposable.dispose();
	}
}

export async function fetchWithCancellationAndTimeout<T>(
	input: RequestInfo | URL,
	init: RequestInit,
	token: vscode.CancellationToken,
	timeoutMs: number,
	consume: (response: Response) => Promise<T>
): Promise<T> {
	if (token.isCancellationRequested) {
		throw new vscode.CancellationError();
	}
	const controller = new AbortController();
	let timedOut = false;
	const timeout = setTimeout(
		() => {
			timedOut = true;
			controller.abort();
		},
		Math.max(1, timeoutMs)
	);
	const disposable = token.onCancellationRequested(() => controller.abort());
	try {
		const response = await fetch(input, { ...init, signal: controller.signal });
		// Keep the cancellation listener and deadline alive until the response
		// body has been completely consumed. A fetch() promise can resolve after
		// headers while response.text()/json() remains stalled.
		return await consume(response);
	} catch (err) {
		if (token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		if (timedOut) {
			throw new RequestTimeoutError(`Request timed out after ${timeoutMs}ms`, timeoutMs);
		}
		if (err instanceof HttpError || err instanceof ProviderProtocolError) {
			throw err;
		}
		const message = err instanceof Error ? err.message : String(err);
		throw new NetworkError(message, err);
	} finally {
		clearTimeout(timeout);
		disposable.dispose();
	}
}

/**
 * Fetch the list of models from GenStudio API.
 * @param apiKey The GenStudio API key used to authenticate.
 */
export async function fetchModels(
	apiKey: string,
	userAgent: string,
	output: GenStudioLogger,
	token: vscode.CancellationToken,
	modelsUrl = defaultProfile(getGenStudioConfiguration(vscode.workspace)).discovery
): Promise<NormalizedGenStudioModelsResponse> {
	const timeoutMs = Math.max(
		1000,
		getGenStudioConfiguration(vscode.workspace).get<number>("modelDiscoveryTimeoutMs", 15000)
	);
	logInfo(output, `Fetching models from ${endpointForLog(modelsUrl)}`);

	try {
		return await fetchWithCancellationAndTimeout(
			modelsUrl,
			{
				method: "GET",
				redirect: "error",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"User-Agent": userAgent,
				},
			},
			token,
			timeoutMs,
			async (resp) => {
				if (!resp.ok) {
					throw await readHttpErrorResponse(resp);
				}
				let payload: unknown;
				try {
					payload = await resp.json();
				} catch (err) {
					throw new ProviderProtocolError(
						`GenStudio models response was not valid JSON: ${err instanceof Error ? err.message : String(err)}`
					);
				}
				const normalized = normalizeGenStudioModelsResponse(payload);
				if (!normalized.ok) {
					throw new ProviderProtocolError(normalized.error);
				}
				const result = normalized.value;
				logInfo(output, `Parsed ${result.models.length} unique models from ${result.rawModelCount} API rows`);
				if (result.malformedModelCount > 0 || result.duplicateModelCount > 0) {
					logWarn(
						output,
						`Ignored ${result.malformedModelCount} malformed and ${result.duplicateModelCount} duplicate model rows`
					);
				}
				return result;
			}
		);
	} catch (err) {
		if (err instanceof Error) {
			logError(output, `Failed to fetch GenStudio models: ${sanitizeForLog(err.message)}`);
		} else {
			logError(output, `Failed to fetch GenStudio models: ${sanitizeForLog(String(err))}`);
		}
		throw err;
	}
}

/**
 * Try to parse a JSON object from a string.
 * @param text The input string.
 * @returns Parsed object or ok:false.
 */
export function tryParseJSONObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
	try {
		if (!text || !/[{]/.test(text)) {
			return { ok: false };
		}
		const value = JSON.parse(text);
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return { ok: true, value };
		}
		return { ok: false };
	} catch {
		return { ok: false };
	}
}

/**
 * 检查是否为图片MIME类型
 */
export function isImageMimeType(mimeType: string): boolean {
	return mimeType.startsWith("image/") && ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mimeType);
}

/**
 * Type guard for LanguageModelToolResultPart-like values.
 * @param value Unknown value to test.
 */
export function isToolResultPart(value: unknown): value is { callId: string; content?: ReadonlyArray<unknown> } {
	if (!value || typeof value !== "object") {
		return false;
	}
	const obj = value as Record<string, unknown>;
	const hasCallId = typeof obj.callId === "string";
	const hasContent = "content" in obj;
	return hasCallId && hasContent;
}

/**
 * Concatenate tool result content into a single text string.
 * @param pr Tool result-like object with content array.
 */
export function collectToolResultText(pr: { content?: ReadonlyArray<unknown> }): string {
	let text = "";
	for (const c of pr.content ?? []) {
		if (c instanceof vscode.LanguageModelTextPart) {
			text += c.value;
		} else if (typeof c === "string") {
			text += c;
		} else if (c instanceof vscode.LanguageModelDataPart && c.mimeType === "cache_control") {
			/* ignore */
		} else {
			try {
				text += JSON.stringify(c);
			} catch {
				/* ignore */
			}
		}
	}
	return text;
}

/**
 * Convert VS Code tool definitions to OpenAI function tool definitions.
 * @param options Request options containing tools and toolMode.
 */
export function convertToolsToOpenAI(
	options: vscode.ProvideLanguageModelChatResponseOptions,
	requiredToolChoiceControl: RequiredToolChoiceControl = "specified-function",
	stableDefinitions = false
): {
	tools?: OpenAIFunctionToolDef[];
	tool_choice?: "auto" | "required" | { type: "function"; function: { name: string } };
} {
	const tools = options.tools ?? [];
	if (!tools || tools.length === 0) {
		return {};
	}

	const toolDefs: OpenAIFunctionToolDef[] = tools
		.filter((t) => t && typeof t === "object")
		.map((t) => {
			const name = t.name;
			const description = typeof t.description === "string" ? t.description : "";
			const params = t.inputSchema ?? { type: "object", properties: {} };
			return {
				type: "function" as const,
				function: {
					name,
					description,
					parameters: params,
				},
			} satisfies OpenAIFunctionToolDef;
		});

	// Stable, locale-independent order protects the prompt prefix across host
	// restarts. Sort only our new array, never the host list, schema or history.
	if (stableDefinitions) {
		toolDefs.sort((a, b) => (a.function.name < b.function.name ? -1 : a.function.name > b.function.name ? 1 : 0));
	}

	let tool_choice: "auto" | "required" | { type: "function"; function: { name: string } } = "auto";
	if (options.toolMode === vscode.LanguageModelChatToolMode.Required) {
		if (requiredToolChoiceControl === "unsupported") {
			throw new Error("LanguageModelChatToolMode.Required is not supported by this model profile");
		}
		if (requiredToolChoiceControl === "required-string") {
			tool_choice = "required";
		} else {
			if (tools.length !== 1) {
				throw new Error("LanguageModelChatToolMode.Required is not supported with more than one tool");
			}
			tool_choice = { type: "function", function: { name: tools[0].name } };
		}
	}

	return { tools: toolDefs, tool_choice };
}

/**
 * Map VS Code message role to OpenAI message role string.
 * @param message The message whose role is mapped.
 */
export function mapRole(message: vscode.LanguageModelChatRequestMessage): "user" | "assistant" | "system" {
	const USER = vscode.LanguageModelChatMessageRole.User as unknown as number;
	const ASSISTANT = vscode.LanguageModelChatMessageRole.Assistant as unknown as number;
	const r = message.role as unknown as number;
	if (r === USER) {
		return "user";
	}
	if (r === ASSISTANT) {
		return "assistant";
	}
	return "system";
}

/**
 * 创建图片的data URL
 */
export function createDataUrl(dataPart: vscode.LanguageModelDataPart): string {
	const base64Data = Buffer.from(dataPart.data).toString("base64");
	return `data:${dataPart.mimeType};base64,${base64Data}`;
}

/**
 * Create retry configuration from VS Code workspace settings.
 * @returns Retry configuration with default values.
 */
export function createRetryConfig(): RetryConfig {
	const config = getGenStudioConfiguration(vscode.workspace);
	const retryConfig = config.get<RetryConfig>("retry", {
		enabled: true,
		max_attempts: DEFAULT_ATTEMPTS,
		interval_ms: INITIAL_DELAY_MS,
	});

	return {
		enabled: retryConfig.enabled ?? true,
		max_attempts: retryConfig.max_attempts ?? DEFAULT_ATTEMPTS,
		interval_ms: retryConfig.interval_ms ?? INITIAL_DELAY_MS,
		status_codes: retryConfig.status_codes,
	};
}

async function waitToRetry(
	ms: number,
	attempt: number,
	max: number,
	token: vscode.CancellationToken,
	reason: TransportDecision["reason"]
) {
	if (!vscode.window?.withProgress) return cancellableDelay(ms, token);
	const seconds = Math.ceil(ms / 100) / 10;
	const title =
		reason === "rate_limit"
			? vscode.l10n.t("GenStudio rate limit reached. Retrying in {0}s (attempt {1}/{2}).", seconds, attempt, max)
			: vscode.l10n.t("GenStudio request failed. Retrying in {0}s (attempt {1}/{2}).", seconds, attempt, max);
	await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title, cancellable: true },
		async (_, cancel) => {
			if (token.isCancellationRequested || cancel.isCancellationRequested) throw new vscode.CancellationError();
			const linked = new vscode.CancellationTokenSource();
			const listeners = [token, cancel].map((t) => t.onCancellationRequested(() => linked.cancel()));
			try {
				await cancellableDelay(ms, linked.token);
			} finally {
				for (const listener of listeners) listener.dispose();
				linked.dispose();
			}
		}
	);
}

// Only wrap the HTTP exchange up to acceptance. Never restart a streaming
// parser, tool handoff, or history commit as part of a transport retry.
export async function executeWithRetry<T>(
	fn: (attempt: number) => Promise<T>,
	config: RetryConfig,
	token: vscode.CancellationToken,
	output?: GenStudioLogger,
	onDecision?: (decision: TransportDecision) => void,
	progress: "notification" | "silent" = "notification"
): Promise<T> {
	const max = attemptLimit(config);
	for (let attempt = 1; ; attempt++) {
		if (token.isCancellationRequested) throw new vscode.CancellationError();
		try {
			return await fn(attempt);
		} catch (error) {
			if (token.isCancellationRequested) throw new vscode.CancellationError();
			if (!(error instanceof HttpError || error instanceof NetworkError)) throw error;
			const decision = transportPolicy(error instanceof HttpError ? error : {}, config, attempt);
			onDecision?.(decision);
			if (decision.action !== "retry" || decision.delayMs === undefined) throw error;
			logWarn(
				output,
				`GenStudio retry reason=${decision.reason} source=${decision.source} waitMs=${decision.delayMs} nextAttempt=${attempt + 1}/${max}`
			);
			// A title retry still observes server backoff and host cancellation.
			if (progress === "silent") await cancellableDelay(decision.delayMs, token);
			else await waitToRetry(decision.delayMs, attempt + 1, max, token, decision.reason);
		}
	}
}
