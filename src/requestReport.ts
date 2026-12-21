import * as vscode from "vscode";
import type { RequestHistory, RequestSummary } from "./requestDiagnostics";
import { formatTransport } from "./views/formatTransport";

type History = ReturnType<RequestHistory["snapshot"]>;
const label = (r: RequestSummary) =>
	[
		new Date(r.startedAt).toLocaleString(),
		r.model,
		r.protocol && formatTransport(r.protocol),
		r.errorCode ?? r.outcome,
		r.id.slice(0, 8),
	]
		.filter(Boolean)
		.join(" · ");

function details(r: RequestSummary) {
	const attempt = r.attempts.at(-1);
	const count = (u: RequestSummary["usage"]["all"]) =>
		[u.inputTokens + (u.missingInput ? "+?" : ""), u.outputTokens + (u.missingOutput ? "+?" : "")].join("/");
	return [
		attempt?.httpStatus && "HTTP " + attempt.httpStatus,
		attempt?.stream?.terminal,
		...r.attempts.filter((a) => a.retryDecision).map((a) => [a.errorCode, a.retryDecision].join(" → ")),
		attempt?.trace,
		vscode.l10n.t("Tools submitted: {0}/{1}", r.delivery.toolsSubmitted, r.delivery.toolsAttempted),
		vscode.l10n.t("Failed attempts: {0} · Retries: {1}", count(r.usage.failed), count(r.usage.retries)),
	]
		.filter(Boolean)
		.join(" · ");
}

export function requestLines(history: History) {
	const lines = ["", vscode.l10n.t("Recent failures in this window")];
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

async function copy(record: RequestSummary, extensionVersion: string) {
	await vscode.env.clipboard.writeText(
		JSON.stringify({ extensionVersion, vscodeVersion: vscode.version, request: record }, null, 2)
	);
	void vscode.window.showInformationMessage(
		vscode.l10n.t("Diagnostic report copied. Review model and request IDs before sharing.")
	);
}

export function registerRequestReport(history: () => History, version: string) {
	return vscode.commands.registerCommand("genstudio.copyDiagnosticReport", async () => {
		const { recent, failures } = history();
		if (!recent.length) return vscode.window.showInformationMessage(vscode.l10n.t("No requests in this window yet."));
		const records = [...new Set([...failures, ...recent])];
		const item = await vscode.window.showQuickPick(
			records.map((record) => ({ label: label(record), description: details(record), record })),
			{
				matchOnDescription: true,
				placeHolder: vscode.l10n.t(
					"Choose a request to copy. Recent failures appear first. Includes model and request IDs."
				),
			}
		);
		if (item) await copy(item.record, version);
	});
}

export async function showRecoveryError(record: RequestSummary, version: string) {
	const history = record.errorCode === "GEMINI_HISTORY_SIGNATURE_MISSING";
	const mismatch = record.errorCode === "GEMINI_PREFIX_MISMATCH";
	const retry = record.attempts.some((a) => a.trigger === "signature_retry");
	const unsigned = record.errorCode?.startsWith("GEMINI_SIGNATURE_");
	const handoff = record.delivery.toolsAttempted > 0 && record.delivery.uncertain;
	if (!handoff && !history && !mismatch && !unsigned && !retry) return false;
	const message = history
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
	const show = vscode.l10n.t("Show Diagnostics"),
		report = vscode.l10n.t("Copy Diagnostic Report");
	const choice = await vscode.window.showWarningMessage(message, show, report);
	if (choice === report) await copy(record, version);
	if (choice === show) await vscode.commands.executeCommand("genstudio.showDiagnostics");
	return true;
}
