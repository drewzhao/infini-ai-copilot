import { getGenStudioConfiguration } from "../brandConfiguration";
import * as vscode from "vscode";

import {
	applyExactToolCallingOverride,
	isExactToolCallingPattern,
	matchingToolCallingPatterns,
	type AgentEligibilityOverride,
} from "../agentEligibility";
import { testModelConnection } from "../testConnection";
import { formatTransport } from "./formatTransport";
import type { ToolCallingCapabilitySource } from "../modelCapabilities";
import {
	getHiddenModelIds,
	getVisibleModelIds,
	isModelHidden,
	showAllProviderModels,
	updateHiddenModelIds,
	updateVisibleModelIds,
} from "../modelVisibility";
import {
	ADD_PROVIDER_GROUP_COMMAND,
	OPEN_MANAGE_MODELS_COMMAND,
	showAddProviderGroupGuide,
} from "../providerGroupOnboarding";
import { GenStudioChatModelProvider, type GenStudioModelDescription } from "../provider";
import {
	endpointKindForTransport,
	getExactModelRouteOverride,
	matchesRoutePattern,
	parseModelRouteConfigs,
	resetExactModelRouteOverride,
	setExactModelRouteOverride,
	type ProtocolSwitchTransport,
} from "../route";
import type { ModelEndpointKind, ModelRoute } from "../types";
import { logDebug, sanitizeForLog } from "../utils";

interface ModelsRootNode {
	readonly kind: "models-root";
}

interface ModelNode {
	readonly kind: "model";
	readonly id: string;
	readonly group: string;
	readonly connectionId: string;
	readonly hidden: boolean;
	readonly transport: string;
	readonly endpointKind: ModelEndpointKind;
	readonly policyDetail?: string;
	readonly routeSource: ModelRoute["source"];
	readonly toolCalling: boolean;
	readonly toolCallingSource: ToolCallingCapabilitySource;
	readonly imageInput: boolean;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
}

interface AccountRootNode {
	readonly kind: "account-root";
}

interface AccountNode {
	readonly kind: "account";
	readonly name: string;
	readonly modelCount: number;
	readonly managed?: boolean;
	readonly lastError?: string;
	readonly retryAt?: number;
}

interface ActionNode {
	readonly kind: "action";
	readonly icon?: string;
	readonly label: string;
	readonly tooltip: string;
	readonly command: vscode.Command;
}

interface ActionsRootNode {
	readonly kind: "actions-root";
}

interface MessageNode {
	readonly kind: "message";
	readonly label: string;
	readonly tooltip?: string;
}

type InfiniNode =
	| ModelsRootNode
	| ModelNode
	| AccountRootNode
	| AccountNode
	| ActionNode
	| ActionsRootNode
	| MessageNode;

function formatEndpointKind(endpointKind: ModelEndpointKind): string {
	return endpointKind;
}

function formatRouteSource(source: ModelRoute["source"]): string {
	return source;
}

function formatToolCallingSource(source: ToolCallingCapabilitySource): string {
	switch (source) {
		case "user-enabled":
			return vscode.l10n.t("user enabled");
		case "user-disabled":
			return vscode.l10n.t("user disabled");
		case "api":
			return vscode.l10n.t("API metadata");
		case "extension":
			return vscode.l10n.t("extension metadata");
		case "unknown":
			return vscode.l10n.t("unknown");
	}
}

function isProtocolSwitchCandidate(model: GenStudioModelDescription, rawRoutes: unknown): boolean {
	const exact = getExactModelRouteOverride(model.deploymentId ? model.deploymentRoutes : rawRoutes, model.id);
	return model.defaultTransport !== "vertex" || !!exact;
}

function effectiveRouteAfterChange(
	model: GenStudioModelDescription,
	rawRoutes: unknown
): { transport: string; source: ModelRoute["source"]; endpointKind: ModelEndpointKind } {
	const matched = parseModelRouteConfigs(rawRoutes).find((route) => matchesRoutePattern(model.id, route.pattern));
	if (matched) {
		return {
			transport: matched.transport,
			source: "user",
			endpointKind: endpointKindForTransport(matched.transport),
		};
	}
	return {
		transport: model.defaultTransport,
		source: model.defaultRouteSource,
		endpointKind: model.defaultEndpointKind,
	};
}

export class GenStudioModelsTreeProvider implements vscode.TreeDataProvider<InfiniNode>, vscode.Disposable {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<InfiniNode | undefined>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	private readonly _disposables: vscode.Disposable[] = [];

	constructor(
		private readonly provider: GenStudioChatModelProvider,
		private readonly output?: vscode.OutputChannel | vscode.LogOutputChannel
	) {
		this._disposables.push(
			provider.onDidChangeLanguageModelChatInformation(() => this._onDidChangeTreeData.fire(undefined)),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration("genstudio") || event.affectsConfiguration("infiniai")) {
					this._onDidChangeTreeData.fire(undefined);
				}
			})
		);
	}

	dispose(): void {
		for (const d of this._disposables) {
			d.dispose();
		}
		this._onDidChangeTreeData.dispose();
	}

	refresh(): void {
		this._onDidChangeTreeData.fire(undefined);
	}

	getTreeItem(node: InfiniNode): vscode.TreeItem {
		switch (node.kind) {
			case "models-root": {
				const item = new vscode.TreeItem(vscode.l10n.t("Models"), vscode.TreeItemCollapsibleState.Expanded);
				item.iconPath = new vscode.ThemeIcon("server");
				item.contextValue = "genstudio.models";
				return item;
			}
			case "model": {
				const item = new vscode.TreeItem(node.id, vscode.TreeItemCollapsibleState.None);
				const protocol = formatTransport(node.transport);
				const limits = node.maxInputTokens.toLocaleString() + "/" + node.maxOutputTokens.toLocaleString();
				const details = [node.group, protocol, limits];
				if (node.hidden) details.push(vscode.l10n.t("Hidden"));
				item.description = details.join(" · ");
				const lines = [
					vscode.l10n.t("Provider group: {0}", node.group),
					vscode.l10n.t("Route: {0}", protocol),
					node.policyDetail ?? vscode.l10n.t("Route source: {0}", formatRouteSource(node.routeSource)),
					vscode.l10n.t("Endpoint: {0}", formatEndpointKind(node.endpointKind)),
					vscode.l10n.t(
						"GenStudio provider filter: {0}",
						node.hidden ? vscode.l10n.t("excluded") : vscode.l10n.t("included")
					),
					vscode.l10n.t("VS Code Manage Models visibility is configured separately."),
					vscode.l10n.t(
						"Agent eligibility: {0} ({1})",
						node.toolCalling ? vscode.l10n.t("enabled") : vscode.l10n.t("disabled"),
						formatToolCallingSource(node.toolCallingSource)
					),
					vscode.l10n.t("Images: {0}", node.imageInput ? vscode.l10n.t("yes") : vscode.l10n.t("no")),
					vscode.l10n.t("Max input tokens: {0}", node.maxInputTokens.toLocaleString()),
					vscode.l10n.t("Max output tokens: {0}", node.maxOutputTokens.toLocaleString()),
				];
				item.tooltip = new vscode.MarkdownString(lines.map((l) => `- ${l}`).join("\n"));
				item.iconPath = new vscode.ThemeIcon(
					node.hidden ? "eye-closed" : node.imageInput ? "device-camera" : "symbol-method"
				);
				item.contextValue = node.hidden ? "genstudio.model.hidden" : "genstudio.model.visible";
				return item;
			}
			case "account-root": {
				const item = new vscode.TreeItem(vscode.l10n.t("Provider Groups"), vscode.TreeItemCollapsibleState.Expanded);
				item.iconPath = new vscode.ThemeIcon("account");
				item.contextValue = "genstudio.account";
				return item;
			}
			case "account": {
				const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.None);
				item.description = node.lastError
					? vscode.l10n.t("Discovery failed")
					: vscode.l10n.t("{0} models", node.modelCount);
				item.iconPath = new vscode.ThemeIcon(node.lastError ? "error" : "key");
				item.contextValue = "genstudio.accountKey";
				item.tooltip = node.lastError
					? `${node.lastError}${
							node.retryAt
								? `\n${vscode.l10n.t("Automatic retry available after {0}.", new Date(node.retryAt).toLocaleTimeString())}`
								: ""
						}`
					: node.managed
						? vscode.l10n.t("Use Manage Deployments and Accounts to change this key.")
						: vscode.l10n.t("API key and lifecycle are managed by this VS Code provider group.");
				return item;
			}
			case "action": {
				const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
				item.iconPath = new vscode.ThemeIcon(node.icon ?? "link-external");
				item.tooltip = node.tooltip;
				item.command = node.command;
				return item;
			}
			case "actions-root": {
				const item = new vscode.TreeItem(vscode.l10n.t("Actions"), vscode.TreeItemCollapsibleState.Expanded);
				item.iconPath = new vscode.ThemeIcon("tools");
				return item;
			}
			case "message": {
				const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
				item.iconPath = new vscode.ThemeIcon("info");
				if (node.tooltip) {
					item.tooltip = node.tooltip;
				}
				return item;
			}
		}
	}

	async getChildren(node?: InfiniNode): Promise<InfiniNode[]> {
		if (!node) {
			return [{ kind: "actions-root" }, { kind: "account-root" }, { kind: "models-root" }];
		}
		switch (node.kind) {
			case "actions-root":
				return this.getActions();
			case "models-root":
				return this.getModelChildren();
			case "account-root":
				return this.getAccountChildren();
			default:
				return [];
		}
	}

	private getActions(): ActionNode[] {
		const action = (command: string, icon: string, label: string, tooltip: string): ActionNode => ({
			kind: "action",
			icon,
			label,
			tooltip,
			command: { command, title: label },
		});
		return [
			action(
				"genstudio.showDiagnostics",
				"pulse",
				vscode.l10n.t("Show Diagnostics"),
				vscode.l10n.t("Check provider and reasoning replay status without sending a request.")
			),
			action(
				"genstudio.testModelConnection",
				"plug",
				vscode.l10n.t("Test Model Connection"),
				vscode.l10n.t("Choose a model and confirm before sending a short test request.")
			),
			action(
				"genstudio.refreshModels",
				"refresh",
				vscode.l10n.t("Refresh Models"),
				vscode.l10n.t("Cancel any existing discovery operation and retry all resolved GenStudio groups.")
			),
			action(
				"genstudio.manageThinkingReplayCache",
				"database",
				vscode.l10n.t("Manage Thinking Replay Cache"),
				vscode.l10n.t("Review storage settings or clear saved reasoning history.")
			),
			action(
				"genstudio.openLogs",
				"output",
				vscode.l10n.t("Open Logs"),
				vscode.l10n.t("Open the GenStudio output channel.")
			),
		];
	}

	private async getModelChildren(): Promise<InfiniNode[]> {
		try {
			const cancel = new vscode.CancellationTokenSource();
			try {
				const models = await this.provider.getModelDescriptions(false, cancel.token);
				if (models.length === 0) {
					return [
						{
							kind: "message",
							label: vscode.l10n.t(
								"No cached models are available. Add GenStudio in VS Code Manage Models or retry discovery."
							),
						},
					];
				}
				return models.map<ModelNode>((m) => ({
					kind: "model",
					id: m.id,
					group: m.group,
					connectionId: m.connectionId,
					hidden: isModelHidden(m.id),
					transport: m.transport,
					endpointKind: m.endpointKind,
					routeSource: m.routeSource,
					policyDetail: m.policyDetail,
					toolCalling: !!m.toolCalling,
					toolCallingSource: m.toolCallingSource,
					imageInput: !!m.imageInput,
					maxInputTokens: m.maxInputTokens,
					maxOutputTokens: m.maxOutputTokens,
				}));
			} finally {
				cancel.dispose();
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			logDebug(this.output, `Models tree fetch failed: ${sanitizeForLog(message)}`);
			return [
				{
					kind: "message",
					label: vscode.l10n.t("Failed to load models"),
					tooltip: message,
				},
			];
		}
	}

	private async getAccountChildren(): Promise<InfiniNode[]> {
		const children: InfiniNode[] = this.provider.getProviderGroupDiagnostics().map((group) => ({
			kind: "account",
			name: group.name,
			modelCount: group.modelCount,
			managed: group.managed,
			lastError: group.lastError,
			retryAt: group.retryAt,
		}));
		if (children.length === 0) {
			children.push({
				kind: "message",
				label: vscode.l10n.t("No GenStudio provider group has been resolved in this window."),
			});
		}
		children.push(
			{
				kind: "action",
				label: vscode.l10n.t("Manage deployments and accounts…"),
				tooltip: vscode.l10n.t("Add a gateway or another account with its own API Key."),
				command: { command: "genstudio.manageDeployments", title: vscode.l10n.t("Manage deployments and accounts…") },
			},
			{
				kind: "action",
				label: vscode.l10n.t("Add Provider Group…"),
				tooltip: vscode.l10n.t("Learn what Group Name means, then add a GenStudio API key in VS Code."),
				command: { command: ADD_PROVIDER_GROUP_COMMAND, title: vscode.l10n.t("Add GenStudio Provider Group") },
			},
			{
				kind: "action",
				label: vscode.l10n.t("Manage Provider Groups…"),
				tooltip: vscode.l10n.t("Open VS Code Manage Models to add, edit, or remove GenStudio provider groups."),
				command: { command: OPEN_MANAGE_MODELS_COMMAND, title: vscode.l10n.t("Open VS Code Manage Models") },
			},
			{
				kind: "action",
				label: vscode.l10n.t("Open Dashboard"),
				tooltip: vscode.l10n.t("Open the GenStudio dashboard in a browser."),
				command: {
					command: "vscode.open",
					title: vscode.l10n.t("Open Dashboard"),
					arguments: [vscode.Uri.parse(this.provider.dashboardUrl)],
				},
			}
		);
		return children;
	}
}

export function registerGenStudioModelsTreeView(
	provider: GenStudioChatModelProvider,
	output?: vscode.OutputChannel | vscode.LogOutputChannel
): vscode.Disposable {
	const treeDataProvider = new GenStudioModelsTreeProvider(provider, output);
	const view = vscode.window.createTreeView("infiniai.modelsView", {
		treeDataProvider,
		showCollapseAll: true,
	});
	const disposables: vscode.Disposable[] = [
		treeDataProvider,
		view,
		vscode.commands.registerCommand("genstudio.testModelConnection", (node?: ModelNode) =>
			testModelConnection(provider, node)
		),
		vscode.commands.registerCommand("genstudio.refreshModels", async () => {
			try {
				await provider.refreshProviderGroupsWithProgress();
				treeDataProvider.refresh();
			} catch (err) {
				if (err instanceof vscode.CancellationError) {
					return;
				}
				const manage = vscode.l10n.t("Manage Models");
				const logs = vscode.l10n.t("Open Logs");
				const choice = await vscode.window.showErrorMessage(
					vscode.l10n.t(
						"GenStudio model discovery failed: {0}",
						sanitizeForLog(err instanceof Error ? err.message : String(err), 240)
					),
					manage,
					logs
				);
				if (choice === manage) {
					await vscode.commands.executeCommand("genstudio.openManageModels");
				} else if (choice === logs) {
					output?.show(true);
				}
			}
		}),
		vscode.commands.registerCommand("genstudio.hideModel", async (node?: InfiniNode) => {
			const modelId = await resolveModelId(node, provider, false);
			if (!modelId) {
				return;
			}
			const hiddenModelIds = getHiddenModelIds();
			const visibleModelIds = getVisibleModelIds();
			hiddenModelIds.add(modelId);
			visibleModelIds.delete(modelId);
			await updateHiddenModelIds([...hiddenModelIds]);
			await updateVisibleModelIds([...visibleModelIds]);
			treeDataProvider.refresh();
			const action = await vscode.window.showInformationMessage(
				vscode.l10n.t(
					"{0} is excluded by the GenStudio provider filter. VS Code Manage Models visibility is separate.",
					modelId
				),
				vscode.l10n.t("Reset Filters")
			);
			if (action === vscode.l10n.t("Reset Filters")) {
				await showAllProviderModels();
				treeDataProvider.refresh();
			}
		}),
		vscode.commands.registerCommand("genstudio.showModel", async (node?: InfiniNode) => {
			const modelId = await resolveModelId(node, provider, true);
			if (!modelId) {
				return;
			}
			const hiddenModelIds = getHiddenModelIds();
			const visibleModelIds = getVisibleModelIds();
			hiddenModelIds.delete(modelId);
			visibleModelIds.add(modelId);
			await updateHiddenModelIds([...hiddenModelIds]);
			await updateVisibleModelIds([...visibleModelIds]);
			treeDataProvider.refresh();
		}),
		vscode.commands.registerCommand("genstudio.showAllModels", async () => {
			await showAllProviderModels();
			treeDataProvider.refresh();
		}),
		vscode.commands.registerCommand(ADD_PROVIDER_GROUP_COMMAND, showAddProviderGroupGuide),
		vscode.commands.registerCommand(OPEN_MANAGE_MODELS_COMMAND, () =>
			vscode.commands.executeCommand("workbench.action.chat.manage")
		),
		vscode.commands.registerCommand("genstudio.switchModelProtocol", async (node?: InfiniNode) => {
			const model = await resolveProtocolModel(node, provider);
			if (!model) {
				return;
			}
			await switchModelProtocol(model, treeDataProvider, provider);
		}),
		vscode.commands.registerCommand("genstudio.configureAgentEligibility", async (node?: InfiniNode) => {
			const model = await resolveAgentEligibilityModel(node, provider);
			if (!model) {
				return;
			}
			await configureAgentEligibility(model, treeDataProvider);
		}),
		vscode.commands.registerCommand("genstudio.openSettings", () =>
			vscode.commands.executeCommand("workbench.action.openSettings", "genstudio")
		),
		vscode.commands.registerCommand("genstudio.openLogs", () => output?.show(true)),
	];
	return vscode.Disposable.from(...disposables);
}

interface ProtocolModelPick extends vscode.QuickPickItem {
	readonly model: GenStudioModelDescription;
}

interface ProtocolActionPick extends vscode.QuickPickItem {
	readonly transport?: ProtocolSwitchTransport;
	readonly reset?: boolean;
}

interface AgentEligibilityModelPick extends vscode.QuickPickItem {
	readonly model: GenStudioModelDescription;
}

interface AgentEligibilityActionPick extends vscode.QuickPickItem {
	readonly override: AgentEligibilityOverride;
}

const TOOL_CALLING_ENABLE_SETTING = "toolCallingModels";
const TOOL_CALLING_DISABLE_SETTING = "disableToolCallingModels";

function currentAgentEligibilityLabel(model: GenStudioModelDescription): string {
	return vscode.l10n.t(
		"{0} ({1})",
		model.toolCalling ? vscode.l10n.t("Agent enabled") : vscode.l10n.t("Agent disabled"),
		formatToolCallingSource(model.toolCallingSource)
	);
}

async function resolveAgentEligibilityModel(
	node: InfiniNode | undefined,
	provider: GenStudioChatModelProvider
): Promise<GenStudioModelDescription | undefined> {
	const cancel = new vscode.CancellationTokenSource();
	try {
		const models = await provider.getModelDescriptions(false, cancel.token);
		if (node?.kind === "model") {
			return models.find((candidate) => candidate.id === node.id && candidate.group === node.group);
		}

		const byId = new Map<string, GenStudioModelDescription[]>();
		for (const model of models) {
			const entries = byId.get(model.id) ?? [];
			entries.push(model);
			byId.set(model.id, entries);
		}
		const picks = [...byId.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map<AgentEligibilityModelPick>(([id, entries]) => ({
				label: id,
				description: currentAgentEligibilityLabel(entries[0]),
				detail: vscode.l10n.t(
					"Provider groups: {0}. An override applies to this model ID in every group.",
					entries
						.map((entry) => entry.group)
						.sort()
						.join(", ")
				),
				model: entries[0],
			}));
		const pick = await vscode.window.showQuickPick(picks, {
			placeHolder: vscode.l10n.t("Select a GenStudio model to configure for Agent mode"),
			matchOnDescription: true,
			matchOnDetail: true,
		});
		return pick?.model;
	} finally {
		cancel.dispose();
	}
}

function configuredTarget(config: vscode.WorkspaceConfiguration): vscode.ConfigurationTarget {
	const inspections = [
		config.inspect<string[]>(TOOL_CALLING_ENABLE_SETTING),
		config.inspect<string[]>(TOOL_CALLING_DISABLE_SETTING),
	];
	if (inspections.some((inspection) => inspection?.workspaceFolderValue !== undefined)) {
		return vscode.ConfigurationTarget.WorkspaceFolder;
	}
	if (inspections.some((inspection) => inspection?.workspaceValue !== undefined)) {
		return vscode.ConfigurationTarget.Workspace;
	}
	return vscode.ConfigurationTarget.Global;
}

function targetLabel(target: vscode.ConfigurationTarget): string {
	switch (target) {
		case vscode.ConfigurationTarget.WorkspaceFolder:
			return vscode.l10n.t("workspace folder settings");
		case vscode.ConfigurationTarget.Workspace:
			return vscode.l10n.t("workspace settings");
		default:
			return vscode.l10n.t("user settings");
	}
}

async function showWildcardOverrideConflict(modelId: string, patterns: readonly string[]): Promise<void> {
	const openSettings = vscode.l10n.t("Open Settings");
	const choice = await vscode.window.showWarningMessage(
		vscode.l10n.t(
			"{0} is controlled by wildcard pattern(s): {1}. Edit those patterns explicitly to avoid changing other models.",
			modelId,
			patterns.join(", ")
		),
		openSettings
	);
	if (choice === openSettings) {
		await vscode.commands.executeCommand("workbench.action.openSettings", "genstudio tool calling models");
	}
}

async function configureAgentEligibility(
	model: GenStudioModelDescription,
	treeDataProvider: GenStudioModelsTreeProvider
): Promise<void> {
	const automaticDescription =
		model.toolCallingSource === "user-enabled" || model.toolCallingSource === "user-disabled"
			? vscode.l10n.t("Remove the exact user override and use API or extension metadata")
			: vscode.l10n.t("Current automatic result: {0}", currentAgentEligibilityLabel(model));
	const picks: AgentEligibilityActionPick[] = [
		{
			label: "$(circle-outline) " + vscode.l10n.t("Automatic (Recommended)"),
			description: automaticDescription,
			override: "automatic",
		},
		{
			label: "$(tools) " + vscode.l10n.t("Enable for Agent"),
			description: vscode.l10n.t("Assert that this model supports tool calling"),
			detail: vscode.l10n.t("This changes advertised metadata; it cannot add tool support to the upstream model."),
			override: "enabled",
		},
		{
			label: "$(circle-slash) " + vscode.l10n.t("Disable for Agent"),
			description: vscode.l10n.t("Keep this model out of Agent model pickers"),
			override: "disabled",
		},
	];
	const pick = await vscode.window.showQuickPick(picks, {
		placeHolder: vscode.l10n.t("Configure Agent eligibility for {0}", model.id),
		matchOnDescription: true,
		matchOnDetail: true,
	});
	if (!pick) {
		return;
	}

	const config = getGenStudioConfiguration(vscode.workspace);
	const effectiveEnable = config.get<string[]>(TOOL_CALLING_ENABLE_SETTING, []);
	const effectiveDisable = config.get<string[]>(TOOL_CALLING_DISABLE_SETTING, []);
	const enableWildcards = matchingToolCallingPatterns(model.id, effectiveEnable).filter(
		(pattern) => !isExactToolCallingPattern(model.id, pattern)
	);
	const disableWildcards = matchingToolCallingPatterns(model.id, effectiveDisable).filter(
		(pattern) => !isExactToolCallingPattern(model.id, pattern)
	);
	const blockingPatterns =
		pick.override === "automatic"
			? [...enableWildcards, ...disableWildcards]
			: pick.override === "enabled"
				? disableWildcards
				: [];
	if (blockingPatterns.length > 0) {
		await showWildcardOverrideConflict(model.id, blockingPatterns);
		return;
	}

	if (pick.override === "enabled") {
		const enable = vscode.l10n.t("Enable");
		const confirmed = await vscode.window.showWarningMessage(
			vscode.l10n.t(
				"Enable {0} for Agent mode? Only continue if its GenStudio route actually supports tool calling and tool-result replay.",
				model.id
			),
			{ modal: true },
			enable
		);
		if (confirmed !== enable) {
			return;
		}
	}

	const target = configuredTarget(config);
	const next = applyExactToolCallingOverride(
		{ enable: effectiveEnable, disable: effectiveDisable },
		model.id,
		pick.override
	);
	await config.update(TOOL_CALLING_DISABLE_SETTING, next.disable, target);
	await config.update(TOOL_CALLING_ENABLE_SETTING, next.enable, target);
	treeDataProvider.refresh();
	void vscode.window.showInformationMessage(
		vscode.l10n.t("Agent eligibility for {0} is now {1}. Saved in {2}.", model.id, pick.override, targetLabel(target))
	);
}

async function resolveProtocolModel(
	node: InfiniNode | undefined,
	provider: GenStudioChatModelProvider
): Promise<GenStudioModelDescription | undefined> {
	const cancel = new vscode.CancellationTokenSource();
	try {
		const models = await provider.getModelDescriptions(false, cancel.token);
		const rawRoutes = getGenStudioConfiguration(vscode.workspace).get<unknown>("modelRoutes", []);
		if (node?.kind === "model") {
			const model = models.find((candidate) => candidate.id === node.id && candidate.group === node.group);
			if (!model) {
				void vscode.window.showInformationMessage(vscode.l10n.t("GenStudio model {0} is not available.", node.id));
				return undefined;
			}
			if (!isProtocolSwitchCandidate(model, rawRoutes)) {
				void vscode.window.showInformationMessage(
					vscode.l10n.t("{0} follows the protocol of its deployment.", model.id)
				);
				return undefined;
			}
			return model;
		}

		const picks = models
			.filter((model) => isProtocolSwitchCandidate(model, rawRoutes))
			.map<ProtocolModelPick>((model) => ({
				label: model.id,
				description: formatTransport(model.transport),
				detail: vscode.l10n.t("{0}: effective route {1} ({2})", model.group, model.transport, model.routeSource),
				model,
			}));
		if (picks.length === 0) {
			void vscode.window.showInformationMessage(vscode.l10n.t("No models with configurable protocols are available."));
			return undefined;
		}
		const pick = await vscode.window.showQuickPick(picks, {
			placeHolder: vscode.l10n.t("Select a GenStudio model to switch protocol"),
			matchOnDescription: true,
			matchOnDetail: true,
		});
		return pick?.model;
	} finally {
		cancel.dispose();
	}
}

async function switchModelProtocol(
	model: GenStudioModelDescription,
	treeDataProvider: GenStudioModelsTreeProvider,
	provider: GenStudioChatModelProvider
): Promise<void> {
	const config = getGenStudioConfiguration(vscode.workspace);
	const rawRoutes = model.deploymentId ? (model.deploymentRoutes ?? []) : config.get<unknown>("modelRoutes", []);
	const exact = getExactModelRouteOverride(rawRoutes, model.id);
	const chatWarning = model.warnOnChatTools
		? vscode.l10n.t(
				"Tool requests may fail. Chat Completions cannot replay reasoning from Responses. Use Responses for Agent mode."
			)
		: undefined;
	const picks: ProtocolActionPick[] = [
		{
			label: `${model.transport === "openai" ? "$(check) " : ""}${formatTransport("openai")}`,
			description: exact?.transport === "openai" ? vscode.l10n.t("Exact override") : undefined,
			detail: chatWarning,
			transport: "openai",
		},
		{
			label: `${model.transport === "anthropic" ? "$(check) " : ""}${formatTransport("anthropic")}`,
			description: exact?.transport === "anthropic" ? vscode.l10n.t("Exact override") : undefined,
			transport: "anthropic",
		},
		{
			label: (model.transport === "responses" ? "$(check) " : "") + formatTransport("responses"),
			description: exact?.transport === "responses" ? vscode.l10n.t("Exact override") : undefined,
			transport: "responses",
		},
	];
	if (model.supportedTransports?.length) {
		for (const pick of picks)
			if (pick.transport && !model.supportedTransports.includes(pick.transport) && !pick.description)
				pick.description = vscode.l10n.t("Not declared by this deployment");
	}
	if (exact) {
		picks.push(
			{ label: vscode.l10n.t("Reset"), kind: vscode.QuickPickItemKind.Separator },
			{
				label: vscode.l10n.t("Reset exact override"),
				description: vscode.l10n.t("Use matching wildcard or catalog default"),
				reset: true,
			}
		);
	}

	const pick = await vscode.window.showQuickPick(picks, {
		placeHolder: vscode.l10n.t("Select protocol for {0}", model.id),
		matchOnDescription: true,
	});
	if (!pick) {
		return;
	}

	const nextRoutes = pick.reset
		? resetExactModelRouteOverride(rawRoutes, model.id)
		: setExactModelRouteOverride(rawRoutes, model.id, pick.transport ?? "anthropic");
	const effective = effectiveRouteAfterChange(model, nextRoutes);
	if (chatWarning && model.transport !== "openai" && effective.transport === "openai") {
		const proceed = vscode.l10n.t("Switch to Chat Completions");
		const answer = await vscode.window.showWarningMessage(
			vscode.l10n.t("Switch {0} to Chat Completions?", model.id),
			{ modal: true, detail: chatWarning },
			proceed
		);
		if (answer !== proceed) {
			return;
		}
	}
	if (model.deploymentId)
		await provider.switchDeploymentProtocol(model.deploymentId, model.id, pick.reset ? undefined : pick.transport);
	else await config.update("modelRoutes", nextRoutes, vscode.ConfigurationTarget.Global);
	treeDataProvider.refresh();

	const source = effective.source === "user" && pick.reset ? vscode.l10n.t("matching override") : effective.source;
	void vscode.window.showInformationMessage(
		vscode.l10n.t("{0} now uses {1} ({2}).", model.id, formatTransport(effective.transport), source)
	);
}

async function resolveModelId(
	node: InfiniNode | undefined,
	provider: GenStudioChatModelProvider,
	hiddenOnly: boolean
): Promise<string | undefined> {
	if (node?.kind === "model") {
		return node.id;
	}
	const cancel = new vscode.CancellationTokenSource();
	try {
		const models = await provider.getModelDescriptions(false, cancel.token);
		const picks = models
			.filter((model) => (hiddenOnly ? isModelHidden(model.id) : !isModelHidden(model.id)))
			.map((model) => ({
				label: model.id,
				description: model.transport,
			}));
		if (picks.length === 0) {
			void vscode.window.showInformationMessage(
				hiddenOnly
					? vscode.l10n.t("No GenStudio models are excluded by the provider filter.")
					: vscode.l10n.t("No included GenStudio models are available to exclude.")
			);
			return undefined;
		}
		const pick = await vscode.window.showQuickPick(picks, {
			placeHolder: hiddenOnly
				? vscode.l10n.t("Select a GenStudio model to include")
				: vscode.l10n.t("Select a GenStudio model to exclude"),
		});
		return pick?.label;
	} finally {
		cancel.dispose();
	}
}
