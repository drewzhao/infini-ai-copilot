import type { ReplaySnapshot } from "./replayDiagnostics";
import * as vscode from "vscode";
import { safeCacheRequest } from "./anthropic/cacheDiagnostics";
import {
	diagnosticContext,
	diagnosticThinking,
	diagnosticTimeout,
	diagnosticTitlePurpose,
	diagnosticTransport,
	type RequestHistory,
	type RequestSummary,
	type ThinkingDiagnostic,
} from "./requestDiagnostics";
import { formatTransport } from "./views/formatTransport";

type History = ReturnType<RequestHistory["snapshot"]>;
function kindLabel(r: RequestSummary) {
	if (r.kind === "connection_test") return vscode.l10n.t("Test Connection");
	if (r.kind === "tool_test") return vscode.l10n.t("Test Tool Calling");
	if (r.purpose === "title-initial") return vscode.l10n.t("Generate chat title (background)");
	if (r.purpose === "title-refinement") return vscode.l10n.t("Refine chat title (background)");
	if (r.context?.summaryRequest === true) return vscode.l10n.t("Summarize chat history");
	return vscode.l10n.t("Chat");
}
const label = (r: RequestSummary) =>
	[
		new Date(r.startedAt).toLocaleString(),
		kindLabel(r),
		r.model,
		r.protocol && formatTransport(r.protocol),
		r.errorCode ?? r.outcome,
		r.id.slice(0, 8),
	]
		.filter(Boolean)
		.join(" · ");

function cacheDetails(r: RequestSummary) {
	const cache = r.promptCache;
	const usage = r.attempts.at(-1)?.stream?.usage;
	const chatCounters =
		r.protocol === "openai" &&
		(usage?.cachedTokens !== undefined ||
			usage?.cacheWriteTokens !== undefined ||
			usage?.cacheWrite5mTokens !== undefined ||
			usage?.cacheWrite1hTokens !== undefined);
	if (!cache && !r.requestedCacheTtl && !chatCounters && r.chatCacheMarkers === undefined) return;
	const tokens = [
		r.chatCacheMarkers !== undefined && vscode.l10n.t("Message cache markers sent: {0}", r.chatCacheMarkers),
		!r.context &&
			chatCounters &&
			usage.inputTokens !== undefined &&
			[vscode.l10n.t("Input tokens"), usage.inputTokens].join(" "),
		chatCounters &&
			usage.inputTokens !== undefined &&
			usage.inputTokens > 0 &&
			usage.cachedTokens !== undefined &&
			[vscode.l10n.t("Cache read share"), ((100 * usage.cachedTokens) / usage.inputTokens).toFixed(2) + "%"].join(" "),
		r.requestedCacheTtl && vscode.l10n.t("Requested cache TTL {0}", r.requestedCacheTtl),
		vscode.l10n.t("Prompt cache read {0} / written {1}", usage?.cachedTokens ?? "?", usage?.cacheWriteTokens ?? "?"),
		(usage?.cacheWrite5mTokens !== undefined || usage?.cacheWrite1hTokens !== undefined) &&
			vscode.l10n.t(
				"Reported writes (5m / 1h) {0} / {1}",
				usage?.cacheWrite5mTokens ?? "?",
				usage?.cacheWrite1hTokens ?? "?"
			),
	]
		.filter(Boolean)
		.join(" · ");
	if (!cache) return tokens;
	if (cache.comparison !== "compared") {
		const reason = {
			no_session: vscode.l10n.t("No session ID available to compare request prefixes"),
			no_baseline: vscode.l10n.t("No earlier request available for comparison in this chat"),
			overlap: vscode.l10n.t("Requests overlapped"),
			unavailable: vscode.l10n.t("Comparison unavailable"),
		}[cache.comparison];
		// Local history can be missing after a reload or cleanup. A cache read
		// alone cannot identify the chat that populated the server's cache.
		if (cache.comparison === "no_baseline" && cache.read === "hit") {
			return [tokens, reason, vscode.l10n.t("The service may have reused cached input from another chat")].join(" · ");
		}
		return [tokens, reason].join(" · ");
	}
	const changes = [
		cache.toolsChanged && vscode.l10n.t("Tool definitions changed"),
		cache.systemChanged && vscode.l10n.t("System instructions changed"),
		cache.settingsChanged && vscode.l10n.t("Tool choice or reasoning settings changed"),
		cache.history === "changed" && vscode.l10n.t("Earlier messages changed"),
		cache.history === "shortened" && vscode.l10n.t("Shorter history"),
	].filter(Boolean);
	const unchanged = !changes.length;
	if (unchanged)
		changes.push(
			cache.history === "appended"
				? vscode.l10n.t("Only new messages appended")
				: vscode.l10n.t("Previous prefix unchanged")
		);
	return [
		tokens,
		...changes,
		vscode.l10n.t("Request interval {0}s", Math.floor(cache.gapMs / 1000)),
		cache.previousRequestedTtl &&
			cache.previousRequestedTtl !== r.requestedCacheTtl &&
			vscode.l10n.t("Previous requested TTL {0}", cache.previousRequestedTtl),
		cache.read === "zero" &&
			cache.pastRequestedTtl &&
			vscode.l10n.t("Cache may have expired since the previous request"),
		cache.read === "zero" &&
			!cache.pastRequestedTtl &&
			unchanged &&
			vscode.l10n.t("The extension could not determine why the cache was missed"),
	]
		.filter(Boolean)
		.join(" · ");
}

export function replayTitle(protocol: ReplaySnapshot["protocol"]) {
	return protocol === "Responses"
		? vscode.l10n.t("Responses turns with encrypted_content or reasoning_text in the request")
		: protocol === "Gemini"
			? vscode.l10n.t("Gemini turns with a thoughtSignature in the request")
			: vscode.l10n.t("Reasoning in the request body");
}

export function replayTurnCounts(
	replay: NonNullable<RequestSummary["replay"]>,
	protocol: ReplaySnapshot["protocol"]
): string[] {
	const messages = protocol === "Messages";
	// Without a session identity, the request body cannot establish cross-restart coverage.
	const measured = replay.identified && ["complete", "partial", "missing"].includes(replay.coverage);
	const count = (n: typeof replay.tools) =>
		measured && n.eligible ? n.included + "/" + n.eligible : String(n.included);
	const lines = [];
	if (replay.ordinary) lines.push(vscode.l10n.t("Replies without tools: {0}", count(replay.ordinary)));
	else if (messages) lines.push(vscode.l10n.t("Replies without tools are outside the replay scope."));
	lines.push(vscode.l10n.t("Tool turns: {0}", count(replay.tools)));
	if (messages && replay.empty) {
		lines.push(vscode.l10n.t("Turns without a replayable thinking block (excluded): {0}", replay.empty));
	} else if (protocol === "Chat Completions" && replay.empty) {
		lines.push(vscode.l10n.t("Turns with no reasoning in the original response (excluded): {0}", replay.empty));
	} else if (protocol === "Responses" && replay.empty) {
		lines.push(
			vscode.l10n.t(
				"Original responses with neither encrypted_content nor reasoning_text (excluded): {0}",
				replay.empty
			)
		);
	} else if (protocol === "Gemini" && replay.empty) {
		lines.push(vscode.l10n.t("Turns without an original signature (excluded): {0}", replay.empty));
	}
	if (replay.signedThinkingBlocks) {
		const { included, eligible } = replay.signedThinkingBlocks;
		lines.push(
			vscode.l10n.t("Thinking blocks with both text and a signature: {0}", eligible ? included + "/" + eligible : "0")
		);
	}
	if (replay.signatureOnlyBlocks) {
		lines.push(vscode.l10n.t("Signed thinking blocks with empty text: {0}", replay.signatureOnlyBlocks));
	}
	return lines;
}

export function formatThinkingDiagnostic(value: ThinkingDiagnostic, model?: string) {
	const thinking = diagnosticThinking(value, model);
	if (!thinking) return "";
	const { effective, source, scope, pattern } = thinking;
	const mode = {
		enabled: vscode.l10n.t("Enabled"),
		disabled: vscode.l10n.t("Disabled"),
		auto: vscode.l10n.t("Automatic"),
	}[effective];
	const reason = {
		profile: vscode.l10n.t("Model profile default"),
		builtin: vscode.l10n.t("Built-in rules"),
		genstudio: "genstudio.disableThinkingForModels",
		infiniai: "infiniai.disableThinkingForModels",
		picker: vscode.l10n.t("Model picker"),
		title: vscode.l10n.t("For chat titles only"),
		service: vscode.l10n.t("Unavailable for this model"),
		restored: vscode.l10n.t("Restored recommended settings"),
		default: vscode.l10n.t("Service default"),
	}[source];
	const settings =
		scope &&
		{
			global: vscode.l10n.t("User settings"),
			workspace: vscode.l10n.t("Workspace settings"),
			workspaceFolder: vscode.l10n.t("Workspace folder settings"),
		}[scope];
	return [vscode.l10n.t("Thinking mode"), mode, settings, reason, pattern && vscode.l10n.t("Matched {0}", pattern)]
		.filter(Boolean)
		.join(" · ");
}

function transportDetails(r: RequestSummary) {
	const last = diagnosticTransport(r.attempts.at(-1)?.transportDecision);
	const first = r.attempts.find((a) => a.transportDecision?.action === "retry");
	let result: string | undefined;
	if (r.outcome === "completed" && first) result = vscode.l10n.t("Completed after retry");
	else if (last?.reason === "quota") result = vscode.l10n.t("Quota exhausted");
	else if (last?.action === "exhausted") result = vscode.l10n.t("Retry limit reached");
	else if (last?.action === "delay_too_long") result = vscode.l10n.t("Requested wait exceeds the retry limit");
	else if (last?.action === "cancelled") result = vscode.l10n.t("Retry cancelled");
	else if (last?.action === "disabled") result = vscode.l10n.t("Retries disabled");
	if (!first && !result) return;
	return [first && (first.httpStatus ? "HTTP " + first.httpStatus : first.errorCode), result]
		.filter(Boolean)
		.join(" → ");
}

// Use the failed HTTP request's deadline. A tool test can include two
// independent deadlines and the first response can already be complete.
export function testProgress(attempt?: RequestSummary["attempts"][number]) {
	if (!attempt) return "";
	const step =
		attempt.trigger === "tool_call"
			? vscode.l10n.t("Requesting the tool call")
			: attempt.trigger === "tool_result"
				? vscode.l10n.t("Returning the tool result")
				: undefined;
	const timeout = diagnosticTimeout(attempt);
	if (!timeout) return step;
	const phase = {
		waiting_headers: vscode.l10n.t("No HTTP response headers received."),
		response_body: vscode.l10n.t(
			"Received HTTP {0} but did not finish reading the response.",
			attempt.httpStatus ?? "?"
		),
		waiting_first_event: vscode.l10n.t("Received HTTP headers but no complete streaming event."),
		streaming: vscode.l10n.t("The response stream started but did not finish in time."),
		after_terminal: vscode.l10n.t("Received an end marker but the request did not finish in time."),
	}[timeout.phase];
	const detail = timeout.limitMs
		? vscode.l10n.t("Timed out after {0} seconds. {1}", timeout.limitMs / 1000, phase)
		: phase;
	return [step ?? vscode.l10n.t("Test Connection"), detail].join(" · ");
}

function contextDetails(r: RequestSummary) {
	const context = r.context && diagnosticContext(r.context);
	const usage = r.attempts.at(-1)?.stream?.usage;
	if (!context && usage?.reasoningTokens === undefined) return;
	return [
		context?.summaryRequest && vscode.l10n.t("Compaction instruction detected"),
		context?.compactedHistory && vscode.l10n.t("Compacted history prefix detected"),
		context?.maxInputTokens &&
			context.maxOutputTokens &&
			vscode.l10n.t("Advertised input/output limits {0}/{1}", context.maxInputTokens, context.maxOutputTokens),
		context?.inputLimit &&
			context.contextLength &&
			vscode.l10n.t("Input limit {0} · Context window {1}", context.inputLimit, context.contextLength),
		context?.hostMaxTokens && vscode.l10n.t("Host output limit {0}", context.hostMaxTokens),
		context?.requestMaxTokens && vscode.l10n.t("Request output limit {0}", context.requestMaxTokens),
		context?.titleMaxTokens && vscode.l10n.t("Title request output limit {0}", context.titleMaxTokens),
		usage && vscode.l10n.t("Last API input/output {0}/{1}", usage.inputTokens ?? "?", usage.outputTokens ?? "?"),
		context?.nearInputLimit && vscode.l10n.t("This request used at least 95% of the input limit."),
		r.errorCode === "INPUT_LIMIT" && inputLimitAdvice(r),
		usage?.reasoningTokens !== undefined && vscode.l10n.t("Of which reasoning tokens {0}", usage.reasoningTokens),
	]
		.filter(Boolean)
		.join(" · ");
}

function inputLimitAdvice(record: RequestSummary) {
	if (record.context?.summaryRequest) {
		return vscode.l10n.t("The chat was too long to summarize. Start a new chat with only the key details.");
	}
	if (record.context?.endsWithToolResult) {
		return vscode.l10n.t(
			"The input exceeded the limit after a tool returned a result. Run /compact and ask for a smaller excerpt. If that fails, start a new chat."
		);
	}
	return vscode.l10n.t(
		"The input was too long. Shorten your message, attach fewer files, or run /compact. If that fails, start a new chat."
	);
}

function details(r: RequestSummary) {
	const attempt = r.attempts.at(-1);
	const protocol =
		r.protocol &&
		({ anthropic: "Messages", openai: "Chat Completions", vertex: "Gemini", responses: "Responses" } as const)[
			r.protocol
		];
	const count = (u: RequestSummary["usage"]["all"]) =>
		[u.inputTokens + (u.missingInput ? "+?" : ""), u.outputTokens + (u.missingOutput ? "+?" : "")].join("/");
	return [
		testProgress(attempt),
		transportDetails(r),
		attempt?.httpStatus && "HTTP " + attempt.httpStatus,
		attempt?.stream?.terminal,
		r.thinking && formatThinkingDiagnostic(r.thinking, r.model),
		contextDetails(r),
		cacheDetails(r),
		attempt &&
			protocol &&
			r.replay &&
			r.errorCode !== "HISTORY_BLOCKED" &&
			[replayTitle(protocol), ...replayTurnCounts(r.replay, protocol)].join(" · "),
		...r.attempts.filter((a) => a.retryDecision).map((a) => [a.errorCode, a.retryDecision].join(" → ")),
		attempt?.trace,
		(!r.kind || r.kind === "chat") &&
			!diagnosticTitlePurpose(r.purpose) &&
			vscode.l10n.t("Tools submitted: {0}/{1}", r.delivery.toolsSubmitted, r.delivery.toolsAttempted),
		vscode.l10n.t("Failed attempts: {0} · Retries: {1}", count(r.usage.failed), count(r.usage.retries)),
	]
		.filter(Boolean)
		.join(" · ");
}

export function requestLines(history: History) {
	const lines = ["", vscode.l10n.t("Recent failures in this VS Code profile")];
	if (!history.failures.length) lines.push(vscode.l10n.t("none"));
	for (const item of history.failures) lines.push(label(item), "  " + details(item));
	lines.push(
		"",
		vscode.l10n.t("Recent requests in this window"),
		vscode.l10n.t(
			"Token counts show input/output. ? means unavailable. Failed attempts and retries may overlap. Do not add them together."
		),
		vscode.l10n.t(
			"Tools submitted counts handoffs to Copilot, not executions. Use GenStudio: Copy Diagnostic Report for the full attempt history."
		)
	);
	for (const item of history.recent) lines.push(label(item), "  " + details(item));
	return lines;
}

export async function copyDiagnosticReport(record: RequestSummary, version: string) {
	// Preserve the versions that produced the failure even after an update.
	const { extensionVersion = version, vscodeVersion = vscode.version, ...request } = record;
	request.purpose = diagnosticTitlePurpose(request.purpose);
	if (request.context) request.context = diagnosticContext(request.context);
	if (request.thinking) request.thinking = diagnosticThinking(request.thinking, request.model);
	if (request.cacheRequest) request.cacheRequest = safeCacheRequest(request.cacheRequest);
	request.attempts = request.attempts.map((a) => ({
		...a,
		timeout: diagnosticTimeout(a),
		transportDecision: diagnosticTransport(a.transportDecision),
	}));
	try {
		await vscode.env.clipboard.writeText(JSON.stringify({ extensionVersion, vscodeVersion, request }, null, 2));
	} catch {
		void vscode.window.showErrorMessage(
			vscode.l10n.t("Could not copy the diagnostic report. Try again from the Command Palette.")
		);
		return;
	}
	void vscode.window.showInformationMessage(
		vscode.l10n.t("Diagnostic report copied. Review model and request IDs before sharing.")
	);
}

export function registerRequestReport(history: () => History | Promise<History>, version: string) {
	return vscode.commands.registerCommand("genstudio.copyDiagnosticReport", async () => {
		const { recent, failures } = await history();
		if (!recent.length && !failures.length)
			return vscode.window.showInformationMessage(vscode.l10n.t("No recent requests or saved failures."));
		const records = [...new Map([...failures, ...recent].map((r) => [r.id, r])).values()];
		const item = await vscode.window.showQuickPick(
			records.map((record) => ({ label: label(record), description: details(record), record })),
			{
				matchOnDescription: true,
				placeHolder: vscode.l10n.t(
					"Choose a request to copy. Recent failures appear first. Includes model and request IDs."
				),
			}
		);
		if (item) await copyDiagnosticReport(item.record, version);
	});
}

export function registerClearDiagnosticHistory(clear: () => Promise<void>) {
	return vscode.commands.registerCommand("genstudio.clearDiagnosticHistory", async () => {
		const confirm = vscode.l10n.t("Clear Diagnostic History");
		const choice = await vscode.window.showWarningMessage(
			vscode.l10n.t("Clear diagnostic history?"),
			{
				modal: true,
				detail: vscode.l10n.t(
					"This removes recent requests from this window, plus saved failures and prompt comparisons from this VS Code profile. Other windows’ recent requests, output logs, chats and reasoning history are unchanged."
				),
			},
			confirm
		);
		if (choice !== confirm) return;
		try {
			await clear();
		} catch {
			void vscode.window.showErrorMessage(
				vscode.l10n.t("Could not clear diagnostic history. Check local storage and try again.")
			);
			return;
		}
		void vscode.window.showInformationMessage(vscode.l10n.t("Diagnostic history cleared."));
	});
}

export async function showRecoveryError(record: RequestSummary, version: string) {
	if (record.errorCode === "INPUT_LIMIT") return offerDiagnostics(record, version, inputLimitAdvice(record));
	const history = record.errorCode === "GEMINI_HISTORY_SIGNATURE_MISSING";
	const mismatch = record.errorCode === "GEMINI_PREFIX_MISMATCH";
	const unsigned = record.errorCode?.startsWith("GEMINI_SIGNATURE_");
	const handoff = record.delivery.toolsAttempted > 0 && record.delivery.uncertain;
	const incomplete = record.outcome === "incomplete";
	// A retry can fail for a different reason. Let the final error determine the recovery action.
	if (!handoff && !history && !mismatch && !unsigned && !incomplete) return false;
	const retry = record.attempts.at(-1)?.trigger === "signature_retry";
	const message = incomplete
		? record.errorCode === "OUTPUT_LIMIT"
			? vscode.l10n.t("The model reached its output limit. The reply may be incomplete.")
			: vscode.l10n.t("The response was incomplete. Check the chat before retrying.")
		: history
			? vscode.l10n.t(
					"A previous Gemini tool signature is unavailable. Check earlier tool results before starting a new chat. This request was not sent."
				)
			: record.delivery.toolsAttempted
				? vscode.l10n.t("Tool delivery may have failed. Check which tools ran before trying again.")
				: mismatch
					? vscode.l10n.t(
							"Gemini’s retry differed from the displayed text or exceeded the safe limit. No tool was submitted. Send the message again."
						)
					: retry
						? vscode.l10n.t(
								"Gemini’s first tool call lacked its signature. One retry failed. No tool was submitted. Send the message again."
							)
						: vscode.l10n.t(
								"Gemini’s first tool call lacked a valid signature. No tool was submitted. Send the message again."
							);
	return offerDiagnostics(record, version, message);
}

async function offerDiagnostics(record: RequestSummary, version: string, message: string) {
	const show = vscode.l10n.t("Show Diagnostics"),
		report = vscode.l10n.t("Copy Diagnostic Report");
	const choice = await vscode.window.showWarningMessage(message, show, report);
	if (choice === report) await copyDiagnosticReport(record, version);
	if (choice === show) await vscode.commands.executeCommand("genstudio.showDiagnostics");
	return true;
}
