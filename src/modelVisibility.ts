import { getGenStudioConfiguration } from "./brandConfiguration";
import * as vscode from "vscode";

import { DEFAULT_HIDDEN_MODEL_PATTERNS, isModelHiddenByVisibilityConfig } from "./modelVisibilityCore";

export { DEFAULT_HIDDEN_MODEL_PATTERNS, isModelHiddenByVisibilityConfig };

export function getHiddenModelIds(): Set<string> {
	return new Set(getGenStudioConfiguration(vscode.workspace).get<string[]>("hiddenModels", []));
}

export function getVisibleModelIds(): Set<string> {
	return new Set(getGenStudioConfiguration(vscode.workspace).get<string[]>("visibleModels", []));
}

export function getHiddenModelPatterns(): string[] {
	return getGenStudioConfiguration(vscode.workspace).get<string[]>("hiddenModelPatterns", [
		...DEFAULT_HIDDEN_MODEL_PATTERNS,
	]);
}

export function isModelHidden(modelId: string): boolean {
	return isModelHiddenByVisibilityConfig(modelId, getHiddenModelIds(), getVisibleModelIds(), getHiddenModelPatterns());
}

export async function updateHiddenModelIds(hiddenModelIds: readonly string[]): Promise<void> {
	await getGenStudioConfiguration(vscode.workspace).update(
		"hiddenModels",
		[...hiddenModelIds].sort(),
		vscode.ConfigurationTarget.Global
	);
}

export async function updateVisibleModelIds(visibleModelIds: readonly string[]): Promise<void> {
	await getGenStudioConfiguration(vscode.workspace).update(
		"visibleModels",
		[...visibleModelIds].sort(),
		vscode.ConfigurationTarget.Global
	);
}

export async function showAllProviderModels(): Promise<void> {
	const config = getGenStudioConfiguration(vscode.workspace);
	await config.update("hiddenModels", [], vscode.ConfigurationTarget.Global);
	await config.update("hiddenModelPatterns", [], vscode.ConfigurationTarget.Global);
	await config.update("visibleModels", [], vscode.ConfigurationTarget.Global);
}
