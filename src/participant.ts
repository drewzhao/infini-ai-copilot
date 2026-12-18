import * as vscode from "vscode";

import type { ReplaySnapshot } from "./replayDiagnostics";
import { GenStudioChatModelProvider } from "./provider";
import { getThinkingReplayStoreMode } from "./thinkingMode";
import { thinkingReplayStore } from "./thinkingReplayStore";
import { GenStudioLogger, logError, sanitizeForLog } from "./utils";

function boolText(value: boolean): string {
	return value ? vscode.l10n.t("yes") : vscode.l10n.t("no");
}

function formatAge(ageMs: number | undefined): string {
	if (ageMs === undefined) {
		return "n/a";
	}
	if (ageMs < 1000) {
		return `${ageMs}ms`;
	}
	const seconds = Math.round(ageMs / 1000);
	if (seconds < 60) {
		return `${seconds}s`;
	}
	return `${Math.round(seconds / 60)}m`;
}

function replayLines(snapshot: ReplaySnapshot, header: string): string[] {
	const coverage = {
		complete: vscode.l10n.t("All eligible turns in the supplied history include reasoning."),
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
	const known = snapshot.identified && snapshot.coverage === "complete";
	const count = (n: ReplaySnapshot["tools"]) => (known ? n.included + "/" + n.eligible : String(n.included));
	const blocked = snapshot.delivery === "blocked";
	return [
		"",
		"### " + header,
		"",
		"- " + [snapshot.model, snapshot.protocol, new Date(snapshot.createdAt).toLocaleString()].join(" · "),
		"- " + delivery[snapshot.delivery],
		...(!snapshot.identified
			? ["- " + vscode.l10n.t("Session identity unavailable. Cross-restart replay is disabled for this request.")]
			: []),
		...(blocked
			? []
			: [
					"- " +
						(snapshot.thinking === "off"
							? vscode.l10n.t("Thinking disabled by request")
							: snapshot.thinking === "on"
								? vscode.l10n.t("Thinking requested")
								: vscode.l10n.t("Model controls thinking")),
					"- " + vscode.l10n.t("Reasoning in the request body"),
					...(snapshot.ordinary
						? ["  - " + vscode.l10n.t("Replies without tools: {0}", count(snapshot.ordinary))]
						: []),
					"  - " + vscode.l10n.t("Tool turns: {0}", count(snapshot.tools)),
					...(snapshot.empty
						? [
								"  - " +
									vscode.l10n.t("Turns with no reasoning in the original response (excluded): {0}", snapshot.empty),
							]
						: []),
					...(snapshot.identified || snapshot.coverage !== "complete" ? ["- " + coverage[snapshot.coverage]] : []),
				]),
	];
}
export function registerGenStudioChatParticipant(
	provider: GenStudioChatModelProvider,
	output: GenStudioLogger,
	getActiveReplayMode = getThinkingReplayStoreMode
): vscode.Disposable {
	const participant = vscode.chat.createChatParticipant("infiniai", async (request, _context, stream, token) => {
		try {
			if (request.command === "doctor") {
				const diagnostic = await provider.getDiagnostics(token);
				const replayMode = getActiveReplayMode();
				const replayStats = thinkingReplayStore.stats();
				const latest = diagnostic.latestReplay;
				const history = diagnostic.lastHistoryReplay;
				const replayModeNote =
					replayMode === "localEncrypted"
						? vscode.l10n.t("Encrypted replay history is available for matching sessions after reload.")
						: vscode.l10n.t("Replay history stays in memory and is lost on reload.");
				stream.markdown(
					[
						`## ${vscode.l10n.t("GenStudio Doctor")}`,
						"",
						`- ${vscode.l10n.t("VS Code")}: ${diagnostic.vscodeVersion}`,
						`- ${vscode.l10n.t("Provider groups")}: ${diagnostic.providerGroupCount}`,
						`- ${vscode.l10n.t("Discovery endpoint")}: ${diagnostic.modelDiscoveryUrl}`,
						`- ${vscode.l10n.t("Cached models")}: ${diagnostic.modelCount}`,
						...(diagnostic.discoveryStats
							? [
									`- ${vscode.l10n.t("Discovery summary")}: ` +
										`${diagnostic.discoveryStats.rawModelCount} ${vscode.l10n.t("rows")}; ` +
										`${diagnostic.discoveryStats.chatModelCount} ${vscode.l10n.t("chat-eligible")}; ` +
										`${diagnostic.discoveryStats.nonChatModelCount} ${vscode.l10n.t("non-chat filtered")}; ` +
										`${diagnostic.discoveryStats.unknownModelTypeCount} ${vscode.l10n.t("unknown-type filtered")}; ` +
										`${diagnostic.discoveryStats.malformedModelCount} ${vscode.l10n.t("malformed")}; ` +
										`${diagnostic.discoveryStats.duplicateModelCount} ${vscode.l10n.t("duplicate")}; ` +
										`${diagnostic.discoveryStats.liveOutputLimitCount} ${vscode.l10n.t("live output limits")}`,
								]
							: []),
						`- ${vscode.l10n.t("Route overrides")}: ${diagnostic.routeConfigCount}`,
						`- ${vscode.l10n.t("Exact model route overrides")}: ${diagnostic.exactModelRouteOverrideCount}`,
						`- ${vscode.l10n.t("Cache age")}: ${formatAge(diagnostic.cacheAgeMs)}`,
						diagnostic.lastError
							? `- ${vscode.l10n.t("Last error")}: ${sanitizeForLog(diagnostic.lastError, 240)}`
							: `- ${vscode.l10n.t("Last error")}: ${vscode.l10n.t("none")}`,
						...diagnostic.groups.map(
							(group) =>
								`- ${vscode.l10n.t("Provider group")} \`${group.name}\`: ${group.modelCount} ${vscode.l10n.t(
									"cached models"
								)}${group.lastError ? `; ${vscode.l10n.t("error")}: ${sanitizeForLog(group.lastError, 160)}` : ""}`
						),
						"",
						...(diagnostic.stale ? [vscode.l10n.t("Using cached model information")] : []),
						...(latest
							? replayLines(latest, vscode.l10n.t("Latest Chat Completions or Messages request in this window"))
							: [vscode.l10n.t("No replay diagnostics yet in this window.")]),
						...(history && history !== latest
							? replayLines(history, vscode.l10n.t("Latest request with assistant history"))
							: []),
						"",
						...(latest
							? [
									vscode.l10n.t(
										"The counts describe the request body only. They do not confirm that the service used the reasoning."
									),
									"",
								]
							: []),
						`### ${vscode.l10n.t("Thinking replay cache")}`,
						"",
						`- ${vscode.l10n.t("Mode")}: \`${replayMode}\` — ${replayModeNote}`,
						`- ${vscode.l10n.t("Entries")}: ${replayStats.entryCount} (${Math.round(replayStats.totalBytes / 1024)} KB)`,
						`- ${vscode.l10n.t(
							"Switch modes with the {0} setting; clear the cache with the {1} command.",
							"`genstudio.thinkingReplayStore`",
							"`GenStudio: Clear Thinking Replay Cache`"
						)}`,
					].join("\n")
				);
				return;
			}

			if (request.command === "models") {
				const refresh = /\brefresh\b/i.test(request.prompt);
				const models = await provider.getModelDescriptions(refresh, token);
				if (models.length === 0) {
					stream.markdown(
						vscode.l10n.t(
							"No GenStudio models are cached. Add a provider group in VS Code Manage Models or retry discovery."
						)
					);
					return;
				}
				const rows = models
					.slice(0, 50)
					.map(
						(model) =>
							`| ${model.group} | \`${model.id}\` | ${model.transport} | ${model.routeSource} | ${boolText(!!model.toolCalling)} | ${boolText(!!model.imageInput)} | ${model.maxInputTokens}/${model.maxOutputTokens} |`
					);
				stream.markdown(
					[
						`## ${vscode.l10n.t("GenStudio Models")}`,
						"",
						`| ${vscode.l10n.t("Provider group")} | ${vscode.l10n.t("Model")} | ${vscode.l10n.t("Route")} | ${vscode.l10n.t("Source")} | ${vscode.l10n.t("Tools")} | ${vscode.l10n.t("Images")} | ${vscode.l10n.t("Input/Output Tokens")} |`,
						"|---|---|---:|---:|---:|---:|---:|",
						...rows,
						models.length > 50 ? `\n${vscode.l10n.t("Showing 50 of {0} models.", models.length)}` : "",
					].join("\n")
				);
				return;
			}

			if (request.command === "test") {
				const result = await provider.testRoute(request.prompt.trim(), token);
				stream.markdown(vscode.l10n.t("GenStudio test passed: {0}", result));
				return;
			}

			stream.markdown(
				[
					vscode.l10n.t("Use one of the GenStudio diagnostics commands:"),
					"",
					`- \`/doctor\` ${vscode.l10n.t("checks configuration and provider health.")}`,
					`- \`/models\` ${vscode.l10n.t("lists discovered models and capabilities.")}`,
					`- \`/models refresh\` ${vscode.l10n.t("refreshes model discovery before listing.")}`,
					`- \`/test\` ${vscode.l10n.t("runs a minimal connectivity request.")}`,
				].join("\n")
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			logError(output, `GenStudio participant failed: ${sanitizeForLog(message)}`);
			if (err instanceof vscode.CancellationError) {
				throw err;
			}
			stream.markdown(vscode.l10n.t("GenStudio command failed: {0}", sanitizeForLog(message, 240)));
		}
	});
	participant.iconPath = new vscode.ThemeIcon("sparkle");
	return participant;
}
