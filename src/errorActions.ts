import * as vscode from "vscode";

import { HttpError, NetworkError, RequestTimeoutError } from "./utils";

const DASHBOARD_URL = "https://cloud.infini-ai.com";

export type ErrorCategory =
	| "auth"
	| "quota"
	| "rate-limit"
	| "network"
	| "timeout"
	| "model-not-found"
	| "server"
	| "unknown";

export interface CategorizedError {
	readonly category: ErrorCategory;
	readonly status?: number;
	readonly message: string;
}

export interface ActionableErrorContext {
	readonly dashboardUrl?: string;
	readonly managed?: boolean;
	readonly providerGroup?: string;
	readonly modelId?: string;
	readonly copyDiagnosticReport?: () => Promise<void>;
}

function isGenStudioAuthenticationRejection(err: HttpError): boolean {
	return err.status === 401 || err.status === 403 || /wrong\s+bearer\s+token|api\s*key/i.test(err.body);
}

export function categorizeError(err: unknown): CategorizedError | undefined {
	if (err instanceof vscode.CancellationError) {
		return undefined;
	}
	if (err instanceof HttpError && err.quota) return { category: "quota", status: err.status, message: err.message };
	if (err instanceof HttpError && err.status === 429) {
		return { category: "rate-limit", status: err.status, message: err.message };
	}
	if (err instanceof HttpError) {
		if (isGenStudioAuthenticationRejection(err)) {
			return { category: "auth", status: err.status, message: err.message };
		}
		if (err.status === 404 && /model/i.test(err.body)) {
			return { category: "model-not-found", status: err.status, message: err.message };
		}
		if (err.status >= 500) {
			return { category: "server", status: err.status, message: err.message };
		}
		return { category: "unknown", status: err.status, message: err.message };
	}
	if (err instanceof NetworkError) {
		return { category: "network", message: err.message };
	}
	if (err instanceof RequestTimeoutError) {
		return { category: "timeout", message: err.message };
	}
	const message = err instanceof Error ? err.message : String(err);
	if (/GenStudio API key not found/i.test(message)) {
		return { category: "auth", message };
	}
	return undefined;
}

/** Offer recovery actions or diagnostics. Returns true if a toast was shown. */
export async function surfaceActionableError(err: unknown, context: ActionableErrorContext = {}): Promise<boolean> {
	if (err instanceof vscode.CancellationError) {
		return false;
	}
	const info = categorizeError(err);
	switch (info?.category) {
		case "auth":
			await showAuthError(context);
			return true;
		case "quota":
			await showQuotaError(context);
			return true;
		case "rate-limit":
			await showRateLimitError(context, err instanceof HttpError ? err.retryAfterMs : undefined);
			return true;
		case "network":
		case "timeout":
			await showNetworkError(info.category, context);
			return true;
		case "model-not-found":
			await showModelNotFoundError(context);
			return true;
		case "server":
			await showServerError(info.status ?? 0, context);
			return true;
		default: {
			if (!context.copyDiagnosticReport) return false;
			const show = vscode.l10n.t("Show Diagnostics");
			const choice = await showNotification(
				context,
				"error",
				info?.status
					? vscode.l10n.t("GenStudio request failed (HTTP {0}).", info.status)
					: vscode.l10n.t("GenStudio request failed."),
				show
			);
			if (choice === show) await vscode.commands.executeCommand("genstudio.showDiagnostics");
			return true;
		}
	}
}

async function showNotification(
	context: ActionableErrorContext,
	severity: "error" | "warning",
	message: string,
	...actions: string[]
): Promise<string | undefined> {
	const copy = vscode.l10n.t("Copy Diagnostic Report");
	if (context.copyDiagnosticReport) actions.push(copy);
	const choice =
		severity === "warning"
			? await vscode.window.showWarningMessage(message, ...actions)
			: await vscode.window.showErrorMessage(message, ...actions);
	if (choice === copy && context.copyDiagnosticReport) {
		await context.copyDiagnosticReport();
		return undefined;
	}
	return choice;
}

async function showAuthError(context: ActionableErrorContext): Promise<void> {
	const manageModels = vscode.l10n.t("Manage Models");
	const getKey = vscode.l10n.t("Get API Key");
	const subject =
		context.modelId && context.providerGroup
			? vscode.l10n.t(
					'GenStudio rejected access to model "{0}" for provider group "{1}".',
					context.modelId,
					context.providerGroup
				)
			: context.providerGroup
				? vscode.l10n.t('GenStudio rejected the API key for provider group "{0}".', context.providerGroup)
				: vscode.l10n.t("GenStudio rejected this request.");
	const choice = await showNotification(
		context,
		"error",
		`${subject} ${vscode.l10n.t("Verify model access or update the provider-group API key.")}`,
		manageModels,
		getKey
	);
	if (choice === manageModels) {
		await vscode.commands.executeCommand(
			context.managed ? "genstudio.manageDeployments" : "genstudio.openManageModels"
		);
	} else if (choice === getKey) {
		await vscode.env.openExternal(vscode.Uri.parse(context.dashboardUrl ?? DASHBOARD_URL));
	}
}

async function showQuotaError(context: ActionableErrorContext): Promise<void> {
	const dashboard = vscode.l10n.t("Open Dashboard");
	const manageModels = vscode.l10n.t("Manage Models");
	const choice = await showNotification(
		context,
		"error",
		vscode.l10n.t("GenStudio quota exceeded. Top up your account or update your API key."),
		dashboard,
		manageModels
	);
	if (choice === dashboard) {
		await vscode.env.openExternal(vscode.Uri.parse(context.dashboardUrl ?? DASHBOARD_URL));
	} else if (choice === manageModels) {
		await vscode.commands.executeCommand(
			context.managed ? "genstudio.manageDeployments" : "genstudio.openManageModels"
		);
	}
}

async function showRateLimitError(context: ActionableErrorContext, waitMs?: number): Promise<void> {
	const settings = vscode.l10n.t("Open Settings");
	const choice = await showNotification(
		context,
		"warning",
		waitMs
			? vscode.l10n.t(
					"GenStudio rate limit reached. The service requested a {0}s wait. Try again later.",
					Math.ceil(waitMs / 1000)
				)
			: vscode.l10n.t("GenStudio rate limit reached. Wait before sending another request."),
		settings
	);
	if (choice === settings) {
		await vscode.commands.executeCommand("workbench.action.openSettings", "genstudio");
	}
}

async function showNetworkError(category: "network" | "timeout", context: ActionableErrorContext): Promise<void> {
	const refresh = vscode.l10n.t("Refresh Models");
	const settings = vscode.l10n.t("Open Settings");
	const choice = await showNotification(
		context,
		"error",
		category === "timeout"
			? vscode.l10n.t("The GenStudio request timed out.")
			: vscode.l10n.t("Cannot reach GenStudio. Check the provider address, network and proxy settings."),
		refresh,
		settings
	);
	if (choice === refresh) {
		await vscode.commands.executeCommand("genstudio.refreshModels");
	} else if (choice === settings) {
		await vscode.commands.executeCommand("workbench.action.openSettings", "genstudio");
	}
}

async function showModelNotFoundError(context: ActionableErrorContext): Promise<void> {
	const refresh = vscode.l10n.t("Refresh Models");
	const choice = await showNotification(
		context,
		"error",
		vscode.l10n.t("GenStudio could not find the selected model. Refresh the model list or select another model."),
		refresh
	);
	if (choice === refresh) {
		await vscode.commands.executeCommand("genstudio.refreshModels");
	}
}

async function showServerError(status: number, context: ActionableErrorContext): Promise<void> {
	const dashboard = vscode.l10n.t("Open Dashboard");
	const choice = await showNotification(
		context,
		"error",
		vscode.l10n.t("GenStudio server error (HTTP {0}).", status),
		dashboard
	);
	if (choice === dashboard) {
		await vscode.env.openExternal(vscode.Uri.parse(context.dashboardUrl ?? DASHBOARD_URL));
	}
}
