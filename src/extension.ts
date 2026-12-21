import { registerClearDiagnosticHistory, registerRequestReport } from "./requestReport";
import { DiagnosticArchive } from "./diagnosticArchive";
import { Deployments } from "./deployments";
import { registerDeployments } from "./views/deployments";
import * as vscode from "vscode";
import { GenStudioChatModelProvider } from "./provider";
import { initStatusBar } from "./statusBar";
import { registerDiagnostics } from "./diagnostics";
import { logInfo, logWarn } from "./utils";
import { registerGenStudioModelsTreeView } from "./views/modelsView";
import { registerReplayCacheCommands } from "./views/replayCache";
import { registerGenStudioUsageDashboard } from "./views/usageDashboard";
import { registerGenStudioLanguageStatus } from "./views/languageStatusItem";
import { getThinkingReplayStoreMode } from "./thinkingMode";
import { thinkingReplayStore } from "./thinkingReplayStore";
import { initializeWindowReplay, copilotReplayStore } from "./windowReplay";

const DISCOVERY_CONFIGURATION_KEYS = [
	"genstudio.gatewayUrl",
	"genstudio.baseUrl",
	"genstudio.anthropic.baseUrl",
	"genstudio.modelDiscoveryUrl",
	"genstudio.modelDiscoveryTimeoutMs",
] as const;

const MODEL_METADATA_CONFIGURATION_KEYS = [
	"genstudio.gemini.longDecodeMaxTokens",
	"genstudio.modelRoutes",
	"genstudio.imageInputModels",
	"genstudio.disableImageInputModels",
	"genstudio.toolCallingModels",
	"genstudio.disableToolCallingModels",
	"genstudio.enableThinkingRoundTripForModels",
	"genstudio.disableThinkingForModels",
] as const;

const MODEL_VISIBILITY_CONFIGURATION_KEYS = [
	"genstudio.hiddenModels",
	"genstudio.hiddenModelPatterns",
	"genstudio.visibleModels",
] as const;

async function configureThinkingReplayStore(context: vscode.ExtensionContext, output: vscode.LogOutputChannel) {
	const root = (context.storageUri ?? context.globalStorageUri).fsPath;
	const storage = await initializeWindowReplay(
		root,
		context.globalStorageUri.fsPath,
		getThinkingReplayStoreMode(),
		context.secrets,
		(message) => logWarn(output, message)
	);
	logInfo(
		output,
		`Thinking replay store initialized copilot=${storage.copilot.mode} workspace=${storage.workspace.mode}`
	);
	return storage;
}

let diagnosticArchive: DiagnosticArchive | undefined;

export async function activate(context: vscode.ExtensionContext) {
	// Build a descriptive User-Agent to help quantify API usage
	const extVersion = context.extension.packageJSON.version ?? "unknown";
	const vscodeVersion = vscode.version;
	// Keep UA minimal: only extension version and VS Code version
	const ua = `genstudio-copilot/${extVersion} VSCode/${vscodeVersion}`;

	const tokenCountStatusBarItem: vscode.StatusBarItem = initStatusBar(context);
	// Create an output channel for logging and add it to subscriptions so it is disposed with the extension
	const output = vscode.window.createOutputChannel("GenStudio", { log: true });
	context.subscriptions.push(output);
	let replayStorage = await configureThinkingReplayStore(context, output);
	let replaySetup = Promise.resolve();

	const deployments = new Deployments(context.secrets);
	diagnosticArchive = new DiagnosticArchive(context.globalStorageUri.fsPath, context.secrets, () =>
		logWarn(output, "Saved failure diagnostics unavailable. Recent requests remain available in this window.")
	);
	// Respect memory-only storage even if VS Code changed settings while the extension was inactive.
	const clearPrefixes = () =>
		diagnosticArchive
			?.clearPrefixes()
			.catch(() => logWarn(output, "Could not clear Messages prompt cache comparisons."));
	if (getThinkingReplayStoreMode() === "memory") void clearPrefixes();
	void diagnosticArchive.load();
	const provider = new GenStudioChatModelProvider(
		ua,
		tokenCountStatusBarItem,
		output,
		deployments,
		extVersion,
		diagnosticArchive
	);
	// Register the GenStudio provider under the vendor id used in package.json
	context.subscriptions.push(
		provider,
		registerDeployments(context.secrets, deployments, () => provider.invalidateDeployments()),
		vscode.lm.registerLanguageModelChatProvider("infiniai", provider),
		registerRequestReport(() => provider.getRequestHistory(), extVersion),
		registerClearDiagnosticHistory(() => provider.clearDiagnosticHistory()),
		registerDiagnostics(provider, () => replayStorage.copilot.mode, extVersion),
		registerGenStudioModelsTreeView(provider, output),
		registerReplayCacheCommands(
			thinkingReplayStore,
			!!context.storageUri,
			async (scope) => {
				await replaySetup;
				return replayStorage[scope];
			},
			copilotReplayStore
		),
		registerGenStudioUsageDashboard(context, provider),
		registerGenStudioLanguageStatus(provider),
		vscode.workspace.onDidChangeConfiguration((event) => {
			const affected = (key: string) =>
				event.affectsConfiguration(key) || event.affectsConfiguration(key.replace(/^genstudio\./, "infiniai."));
			if (DISCOVERY_CONFIGURATION_KEYS.some((key) => affected(key))) {
				provider.refreshModels();
			} else if (MODEL_METADATA_CONFIGURATION_KEYS.some((key) => affected(key))) {
				provider.rebuildCachedModelMetadata();
			} else if (MODEL_VISIBILITY_CONFIGURATION_KEYS.some((key) => affected(key))) {
				provider.notifyModelVisibilityChanged();
			}
			if (affected("genstudio.thinkingReplayStore")) {
				replaySetup = replaySetup
					.then(async () => {
						if (getThinkingReplayStoreMode() === "memory") {
							provider.resetCacheComparison();
							await clearPrefixes();
							// Drain queued writes before the in-memory backend removes the old cache.
							await Promise.all([thinkingReplayStore.clear(), copilotReplayStore.clear()]).catch(() =>
								logWarn(output, "Could not clear the previous replay cache.")
							);
						}
						replayStorage = await configureThinkingReplayStore(context, output);
						provider.resetCacheComparison();
					})
					.catch(() => {
						logWarn(output, "Thinking replay store reconfiguration failed.");
					});
			}
		})
	);

	// Preserve existing keybindings without listing duplicate commands in the palette.
	for (const { command } of context.extension.packageJSON.contributes.commands as { command: string }[]) {
		if (!command.startsWith("genstudio.")) continue;
		const legacy = command.replace(/^genstudio\./, "infiniai.");
		if (!context.extension.packageJSON.activationEvents.includes("onCommand:" + legacy)) continue;
		context.subscriptions.push(
			vscode.commands.registerCommand(legacy, (...args: unknown[]) => vscode.commands.executeCommand(command, ...args))
		);
	}

	logInfo(output, "GenStudio Chat Model Provider activated.");
}

export async function deactivate() {
	await diagnosticArchive?.flush();
	diagnosticArchive = undefined;
}
