import { getGenStudioConfiguration } from "../brandConfiguration";
import * as vscode from "vscode";
import type { ThinkingReplayStoreMode } from "../thinkingMode";
import type { ThinkingReplayStore } from "../thinkingReplayStore";
import { sanitizeForLog } from "../utils";

type StorageStatus = { readonly mode: ThinkingReplayStoreMode; readonly cleanupFailed?: boolean };
type CacheAction = vscode.QuickPickItem & { readonly action: "details" | "model" | "clear" | "mode" };

function size(bytes: number): string {
	if (bytes < 1024) return bytes + " B";
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KiB";
	return (bytes / (1024 * 1024)).toFixed(1) + " MiB";
}

function configuredMode(): ThinkingReplayStoreMode {
	return getGenStudioConfiguration(vscode.workspace).get<ThinkingReplayStoreMode>(
		"thinkingReplayStore",
		"localEncrypted"
	);
}

function modeLabel(active: StorageStatus, configured: ThinkingReplayStoreMode): string {
	if (active.mode === "localEncrypted") return vscode.l10n.t("Encrypted on this device");
	return configured === "memory"
		? vscode.l10n.t("Memory only")
		: vscode.l10n.t("Memory only (encrypted storage unavailable)");
}

async function confirm(message: string, detail: string, button: string): Promise<boolean> {
	return (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button;
}

async function switchMode(target: ThinkingReplayStoreMode, ready: () => Promise<StorageStatus>) {
	const temporary = target === "memory";
	const detail = temporary
		? vscode.l10n.t(
				"This changes the setting for all workspaces. GenStudio deletes saved Copilot reasoning for this profile and local reasoning in each workspace as it opens. Open workspaces switch now. Reloading VS Code discards reasoning held in memory."
			)
		: vscode.l10n.t(
				"This changes the setting for all workspaces. GenStudio starts a new encrypted cache for future replies. Reasoning held only in memory will be lost."
			);
	const message = temporary
		? vscode.l10n.t("Keep reasoning in memory only?")
		: vscode.l10n.t("Save reasoning in an encrypted cache?");
	if (!(await confirm(message, detail, vscode.l10n.t("Change storage mode")))) return;

	await getGenStudioConfiguration(vscode.workspace).update(
		"thinkingReplayStore",
		target,
		vscode.ConfigurationTarget.Global
	);
	const active = await ready();
	if (active.cleanupFailed) {
		void vscode.window.showWarningMessage(
			vscode.l10n.t("Some cache files could not be removed. Check storage permissions and clear the cache again.")
		);
	} else if (active.mode !== target) {
		void vscode.window.showWarningMessage(
			vscode.l10n.t(
				"The requested storage mode is not active. Run GenStudio: Show Diagnostics to check the current mode."
			)
		);
	} else {
		void vscode.window.showInformationMessage(
			vscode.l10n.t("GenStudio reasoning storage updated. {0}", modeLabel(active, target))
		);
	}
}

export function registerReplayCacheCommands(
	workspaceStore: ThinkingReplayStore,
	hasWorkspace: boolean,
	status: (scope: "workspace" | "copilot") => Promise<StorageStatus>,
	copilotStore: ThinkingReplayStore
): vscode.Disposable {
	const scopes = [
		{
			action: "copilot" as const,
			label: vscode.l10n.t("Copilot sessions in this VS Code profile"),
			description: vscode.l10n.t("All workspaces"),
		},
		{
			action: "workspace" as const,
			label: hasWorkspace ? vscode.l10n.t("Current workspace") : vscode.l10n.t("Windows without a workspace"),
			description: vscode.l10n.t("Other requests and earlier versions"),
		},
	];
	type Scope = (typeof scopes)[number];
	const stores = { copilot: copilotStore, workspace: workspaceStore };
	const clearDetail = vscode.l10n.t(
		"This clears local GenStudio reasoning for all accounts in this scope. It does not delete your VS Code chats or data on the server. Earlier reasoning may be unavailable when you continue a chat."
	);

	async function clear({ label: scope, action }: Scope, selected?: { modelId: string; label: string }) {
		const title = selected
			? vscode.l10n.t("{0} · Clear reasoning for {1}?", scope, selected.label)
			: vscode.l10n.t("{0} · Clear reasoning for all models?", scope);
		if (!(await confirm(title, clearDetail, vscode.l10n.t("Clear reasoning")))) return;
		await status(action);
		const store = stores[action];
		if (selected) await store.clearModel(selected.modelId);
		else await store.clear();
		void vscode.window.showInformationMessage(
			selected
				? vscode.l10n.t("Cleared local reasoning for {0}.", selected.label)
				: vscode.l10n.t("GenStudio thinking replay cache cleared.")
		);
	}

	async function manage(target: Scope) {
		const scope = target.label;
		const store = stores[target.action];
		const ready = () => status(target.action);
		await ready();
		await store.prune();
		const active = await ready();
		const configured = configuredMode();
		const limits = store.limits();
		const stats = store.stats();
		const title = vscode.l10n.t("GenStudio reasoning history · {0}", scope);
		const mode = modeLabel(active, configured);
		const summary = vscode.l10n.t(
			"{0} / {1} entries · {2} / {3} · up to {4} days",
			stats.entryCount,
			limits.maxEntries,
			size(stats.totalBytes),
			size(limits.maxTotalBytes),
			Math.ceil(limits.ttlMs / 86400000)
		);
		const pending = vscode.l10n.t("{0} requests in progress", stats.pendingCount);
		const choices: CacheAction[] = [
			{ action: "details", label: vscode.l10n.t("$(info) Storage details"), description: pending, detail: summary },
			{ action: "clear", label: vscode.l10n.t("$(trash) Clear reasoning for all models…") },
			{
				action: "mode",
				label:
					configured === "memory"
						? vscode.l10n.t("$(lock) Use encrypted local storage…")
						: vscode.l10n.t("$(settings-gear) Keep reasoning in memory only…"),
				description: vscode.l10n.t("All workspaces"),
			},
		];
		if (stats.entryCount || stats.pendingCount) {
			choices.splice(1, 0, { action: "model", label: vscode.l10n.t("$(list-filter) Clear reasoning for one model…") });
		}
		const selected = await vscode.window.showQuickPick(choices, { title, placeHolder: mode });
		switch (selected?.action) {
			case "details":
				void vscode.window.showInformationMessage(title, {
					modal: true,
					detail: [
						mode,
						summary,
						pending,
						vscode.l10n.t(
							"Sizes count reasoning data before encryption. Run GenStudio: Show Diagnostics to check replay."
						),
						active.cleanupFailed
							? vscode.l10n.t(
									"Some cache files could not be removed. Check storage permissions and clear the cache again."
								)
							: "",
						active.mode === "memory"
							? vscode.l10n.t("Reloading VS Code discards reasoning held in memory.")
							: vscode.l10n.t("Clearing the cache does not delete your VS Code chats or data on the server."),
					]
						.filter(Boolean)
						.join("\n\n"),
				});
				return;
			case "model": {
				const models = store.modelStats().map(({ modelId, entryCount, totalBytes, pendingCount }) => ({
					modelId,
					label: sanitizeForLog(modelId, 160).replace(/[\r\n]|\$\(/g, " "),
					description: vscode.l10n.t(
						"{0} entries · {1} · {2} requests in progress",
						entryCount,
						size(totalBytes),
						pendingCount
					),
				}));
				const model = await vscode.window.showQuickPick(models, {
					title,
					placeHolder: vscode.l10n.t("Choose a model to clear its local reasoning"),
				});
				if (model) await clear(target, model);
				return;
			}
			case "clear":
				return clear(target);
			case "mode":
				return switchMode(configured === "memory" ? "localEncrypted" : "memory", ready);
		}
	}

	function register(command: string, run: (scope: Scope) => Promise<void>) {
		return vscode.commands.registerCommand(command, async () => {
			try {
				const scope = await vscode.window.showQuickPick(scopes, {
					placeHolder: vscode.l10n.t("Choose which reasoning history to manage"),
				});
				if (scope) await run(scope);
			} catch {
				void vscode.window.showErrorMessage(
					vscode.l10n.t("GenStudio could not update the reasoning cache. Check storage permissions and try again.")
				);
			}
		});
	}
	return vscode.Disposable.from(
		register("genstudio.manageThinkingReplayCache", manage),
		register("genstudio.clearThinkingReplayCache", clear)
	);
}
