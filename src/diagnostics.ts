import { requestLines } from "./requestReport";
import * as vscode from "vscode";
import type { ErrorCategory } from "./errorActions";
import type { GenStudioChatModelProvider } from "./provider";
import { CLOUD_GATEWAY } from "./providerProfile";
import { signatureOmissionCounts, type ReplaySnapshot } from "./replayDiagnostics";
import type { ThinkingReplayStoreMode } from "./thinkingMode";
import { copilotReplayStore } from "./windowReplay";
import type { ThinkingReplayStats } from "./thinkingReplayStore";

type DiagnosticSource = Pick<GenStudioChatModelProvider, "getDiagnostics">;
type DiagnosticSnapshot = Awaited<ReturnType<DiagnosticSource["getDiagnostics"]>>;

function age(ms: number | undefined): string {
	if (ms === undefined) return vscode.l10n.t("Unavailable");
	if (ms < 1000) return ms + "ms";
	return ms < 60000 ? Math.round(ms / 1000) + "s" : Math.round(ms / 60000) + "m";
}

// Never render arbitrary discovery errors. They can contain URLs, credentials or server payloads.
const categories = new Set<ErrorCategory>([
	"auth",
	"quota",
	"rate-limit",
	"network",
	"timeout",
	"model-not-found",
	"server",
	"unknown",
]);
function category(value?: string): string {
	if (!value) return vscode.l10n.t("none");
	return categories.has(value as ErrorCategory) ? value : "unknown";
}

function replayLines(snapshot: ReplaySnapshot, header: string): string[] {
	const coverage = {
		complete: snapshot.signatureOnlyBlocks
			? vscode.l10n.t("All eligible turns include reasoning blocks or signatures.")
			: vscode.l10n.t("All eligible turns in the supplied history include reasoning."),
		partial: vscode.l10n.t("Some turns have no matching reasoning. The original chat is unchanged."),
		missing: vscode.l10n.t("No matching reasoning was found for these turns."),
		unknown: vscode.l10n.t("Reasoning replay could not be verified for this model."),
		none: vscode.l10n.t("No reasoning to replay in this request."),
		conflict: vscode.l10n.t("Ambiguous history was skipped."),
		reset: vscode.l10n.t("A gap required a reset. No historical reasoning was included."),
		disabled: vscode.l10n.t("Reasoning replay is off for this request."),
	};
	const delivery = {
		incomplete: vscode.l10n.t("The stream ended without a complete response."),
		blocked: vscode.l10n.t("Not sent. Required reasoning is missing. Start a new chat."),
		sending: vscode.l10n.t("In progress"),
		failed: vscode.l10n.t("Request failed"),
		cancelled: vscode.l10n.t("Cancelled"),
		completed: vscode.l10n.t("Response completed"),
	};
	const model =
		/^[a-zA-Z0-9_.:+/-]{1,128}$/.test(snapshot.model) && !/(?:^|[^a-z0-9])sk-|:\/\//i.test(snapshot.model)
			? snapshot.model
			: "…";
	const lines = [
		"",
		header,
		[model, snapshot.protocol, new Date(snapshot.createdAt).toLocaleString()].join(" · "),
		delivery[snapshot.delivery],
	];
	if (!snapshot.identified) {
		lines.push(vscode.l10n.t("Session identity unavailable. Cross-restart replay is disabled for this request."));
	}
	if (snapshot.delivery === "blocked") return lines;
	// Coverage for an unidentified session is not evidence that pre-restart turns were restored.
	const measured = snapshot.identified && ["complete", "partial", "missing"].includes(snapshot.coverage);
	const encrypted = snapshot.protocol === "Responses";
	const gemini = snapshot.protocol === "Gemini";
	const count = (n: ReplaySnapshot["tools"]) =>
		measured && n.eligible ? n.included + "/" + n.eligible : String(n.included);
	lines.push(
		snapshot.thinking === "off"
			? vscode.l10n.t("Thinking disabled by request")
			: snapshot.thinking === "on"
				? vscode.l10n.t("Thinking requested")
				: vscode.l10n.t("Model controls thinking"),
		encrypted
			? vscode.l10n.t("Encrypted reasoning in the request body (encrypted_content)")
			: gemini
				? vscode.l10n.t("Gemini turns with a thoughtSignature in the request")
				: vscode.l10n.t("Reasoning in the request body")
	);
	if (snapshot.ordinary) lines.push("  " + vscode.l10n.t("Replies without tools: {0}", count(snapshot.ordinary)));
	lines.push("  " + vscode.l10n.t("Tool turns: {0}", count(snapshot.tools)));
	const { skippedRejectedSignatures, omittedEmptySignatures } = signatureOmissionCounts(snapshot);
	if (skippedRejectedSignatures) {
		lines.push(
			vscode.l10n.t(
				"Empty text signatures skipped after an earlier rejection in this chat ({0})",
				skippedRejectedSignatures
			)
		);
	}
	if (omittedEmptySignatures) {
		lines.push(
			vscode.l10n.t(
				"The service rejected empty text. The retry omitted {0} empty text signatures and kept all tool signatures.",
				omittedEmptySignatures
			)
		);
	}
	if (snapshot.signedThinkingBlocks) {
		const { included, eligible } = snapshot.signedThinkingBlocks;
		lines.push(
			"  " +
				vscode.l10n.t("Thinking blocks with both text and a signature: {0}", eligible ? included + "/" + eligible : "0")
		);
	}
	if (snapshot.signatureOnlyBlocks) {
		lines.push("  " + vscode.l10n.t("Signed thinking blocks with empty text: {0}", snapshot.signatureOnlyBlocks));
	}
	if (snapshot.empty) {
		lines.push(
			"  " +
				(encrypted
					? vscode.l10n.t("Turns with no encrypted reasoning in the original response (excluded): {0}", snapshot.empty)
					: gemini
						? vscode.l10n.t("Turns without an original signature (excluded): {0}", snapshot.empty)
						: snapshot.protocol === "Messages"
							? vscode.l10n.t("Turns without a replayable thinking block (excluded): {0}", snapshot.empty)
							: vscode.l10n.t("Turns with no reasoning in the original response (excluded): {0}", snapshot.empty))
		);
	}
	if (snapshot.identified || snapshot.coverage !== "complete") lines.push(coverage[snapshot.coverage]);
	return lines;
}

/** Render only allowlisted metadata. Omit user-defined labels, endpoint URLs and session identifiers. */
export function buildDiagnosticsReport(
	snapshot: DiagnosticSnapshot,
	mode: ThinkingReplayStoreMode,
	stats: ThinkingReplayStats,
	extensionVersion: string
): string {
	const { latestReplay: latest, lastHistoryReplay: history, discoveryStats: discovery } = snapshot;
	const endpoint = new URL(CLOUD_GATEWAY + "/v1/models");
	const cloud = snapshot.modelDiscoveryUrl === endpoint.host + endpoint.pathname;
	const lines = [
		"GenStudio " + extensionVersion + " · VS Code " + snapshot.vscodeVersion,
		vscode.l10n.t("Local snapshot only. Run Show Diagnostics again to refresh it. Review model IDs before sharing."),
		"",
		vscode.l10n.t("Provider groups") + ": " + snapshot.providerGroupCount,
		vscode.l10n.t("Default discovery endpoint") + ": " + (cloud ? "GenStudio Cloud" : vscode.l10n.t("Custom")),
		vscode.l10n.t("Cached models") + ": " + snapshot.modelCount,
		vscode.l10n.t("Cache age") + ": " + age(snapshot.cacheAgeMs),
		vscode.l10n.t("Last discovery error") + ": " + category(snapshot.lastError),
	];
	if (snapshot.stale) lines.push(vscode.l10n.t("Using cached model information"));
	for (const [index, group] of snapshot.groups.entries()) {
		lines.push(
			"  " +
				[
					vscode.l10n.t("Provider group") + " #" + (index + 1),
					vscode.l10n.t("{0} cached models", group.modelCount),
					age(group.cacheAgeMs),
					...(group.lastError ? [category(group.lastError)] : []),
				].join(" · ")
		);
	}
	if (!snapshot.providerGroupCount) {
		lines.push(vscode.l10n.t("Open VS Code Manage Models to add, edit, or remove GenStudio provider groups."));
	} else if (snapshot.lastError === "auth") {
		lines.push(vscode.l10n.t("Verify model access or update the provider-group API key."));
	} else if (!snapshot.modelCount || snapshot.lastError || snapshot.stale) {
		lines.push(vscode.l10n.t("Run GenStudio: Refresh Models to retry discovery."));
	}
	if (discovery) {
		lines.push(
			vscode.l10n.t("Discovery summary") +
				": " +
				[
					discovery.rawModelCount + " " + vscode.l10n.t("rows"),
					discovery.chatModelCount + " " + vscode.l10n.t("chat-eligible"),
					discovery.nonChatModelCount + " " + vscode.l10n.t("non-chat filtered"),
					discovery.unknownModelTypeCount + " " + vscode.l10n.t("unknown-type filtered"),
					discovery.malformedModelCount + " " + vscode.l10n.t("malformed"),
					discovery.duplicateModelCount + " " + vscode.l10n.t("duplicate"),
					discovery.liveOutputLimitCount + " " + vscode.l10n.t("live output limits"),
				].join(" · ")
		);
	}
	lines.push(
		vscode.l10n.t("Route overrides") + ": " + snapshot.routeConfigCount,
		vscode.l10n.t("Exact model route overrides") + ": " + snapshot.exactModelRouteOverrideCount
	);
	if (snapshot.requests && (snapshot.requests.recent.length || snapshot.requests.failures.length))
		lines.push(...requestLines(snapshot.requests));
	if (latest) {
		lines.push(
			"",
			vscode.l10n.t(
				"The latest request may come from another chat or a background task. Check the model, protocol and time."
			)
		);
		lines.push(...replayLines(latest, vscode.l10n.t("Latest request in this window")));
	} else lines.push("", vscode.l10n.t("No replay diagnostics yet in this window."));
	if (history && history !== latest)
		lines.push(...replayLines(history, vscode.l10n.t("Latest request with assistant history")));
	if ([latest, history].some((snapshot) => snapshot && snapshot.delivery !== "blocked"))
		lines.push(
			vscode.l10n.t(
				"The counts describe the request body only. They do not confirm that the service used the reasoning."
			)
		);
	lines.push(
		"",
		vscode.l10n.t("Thinking replay cache") + " · " + vscode.l10n.t("Copilot sessions in this VS Code profile"),
		vscode.l10n.t("Mode") +
			": " +
			mode +
			" · " +
			(mode === "localEncrypted"
				? vscode.l10n.t("Encrypted replay history is available for matching sessions after reload.")
				: vscode.l10n.t("Replay history stays in memory and is lost on reload.")),
		vscode.l10n.t("Entries") + ": " + stats.entryCount + " (" + Math.round(stats.totalBytes / 1024) + " KB)",
		vscode.l10n.t(
			"Switch modes with the {0} setting; clear the cache with the {1} command.",
			"genstudio.thinkingReplayStore",
			vscode.l10n.t("GenStudio: Clear Thinking Replay Cache")
		)
	);
	return lines.join("\n");
}

export function registerDiagnostics(
	provider: DiagnosticSource,
	storageMode: () => ThinkingReplayStoreMode,
	extensionVersion: string
): vscode.Disposable {
	const uri = vscode.Uri.from({ scheme: "genstudio-diagnostics", path: "/GenStudio Diagnostics.txt" });
	const changed = new vscode.EventEmitter<vscode.Uri>();
	const document = vscode.workspace.registerTextDocumentContentProvider(uri.scheme, {
		onDidChange: changed.event,
		async provideTextDocumentContent(request, token) {
			if (request.toString() !== uri.toString()) return;
			try {
				const snapshot = await provider.getDiagnostics(token);
				return buildDiagnosticsReport(snapshot, storageMode(), copilotReplayStore.stats(), extensionVersion);
			} catch (error) {
				if (error instanceof vscode.CancellationError) throw error;
				return vscode.l10n.t("Diagnostics unavailable. Check the GenStudio gateway settings and try again.");
			}
		},
	});
	const command = vscode.commands.registerCommand("genstudio.showDiagnostics", async () => {
		changed.fire(uri);
		const report = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(report, { preview: true });
	});
	return vscode.Disposable.from(command, document, changed);
}
