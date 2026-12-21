import * as vscode from "vscode";

import type { GenStudioChatModelProvider, GenStudioModelDescription } from "./provider";
import { ToolProbeError } from "./toolProbe";
import { RequestTimeoutError, sanitizeForLog, StreamParseError } from "./utils";
import { formatTransport } from "./views/formatTransport";

type ConnectionProvider = Pick<GenStudioChatModelProvider, "getModelDescriptions" | "testRoute" | "testToolRoute">;

function displayLabel(value: string): string {
	return sanitizeForLog(value, 160)
		.replace(/sk-[\w-]+/gi, "[REDACTED]")
		.replace(/[\r\n]|\$\(/g, " ");
}

function describe(model: GenStudioModelDescription): string {
	const group = displayLabel(model.group);
	return [model.deploymentId ? vscode.l10n.t("Deployment {0}", group) : group, formatTransport(model.transport)].join(
		" · "
	);
}

async function offerRefresh(message: string) {
	const refresh = vscode.l10n.t("Refresh Models");
	if ((await vscode.window.showWarningMessage(message, refresh)) === refresh) {
		await vscode.commands.executeCommand("genstudio.refreshModels");
	}
}

async function staleSelection() {
	await offerRefresh(
		vscode.l10n.t("This model or provider configuration has changed. Refresh Models and select the model again.")
	);
}

async function selectTarget(
	provider: ConnectionProvider,
	node: unknown
): Promise<GenStudioModelDescription | undefined> {
	const source = new vscode.CancellationTokenSource();
	let models: GenStudioModelDescription[];
	try {
		models = await provider.getModelDescriptions(false, source.token, node === undefined);
	} finally {
		source.dispose();
	}
	if (node !== undefined) {
		// Command arguments are untrusted. Never take routes, keys or prompts from the supplied object.
		const candidate = node as Partial<GenStudioModelDescription> & { kind?: string };
		const match =
			candidate?.kind === "model" &&
			models.find(
				(model) =>
					model.connectionId === candidate.connectionId &&
					model.group === candidate.group &&
					model.id === candidate.id &&
					model.transport === candidate.transport
			);
		if (match) return match;
		await staleSelection();
		return;
	}
	if (!models.length) {
		await offerRefresh(
			vscode.l10n.t("No visible GenStudio models. Check your provider configuration and refresh Models.")
		);
		return;
	}
	const picks = models.map((model) => ({ label: displayLabel(model.id), description: describe(model) }));
	const pick = await vscode.window.showQuickPick(picks, {
		placeHolder: vscode.l10n.t("Select a GenStudio model to test"),
		matchOnDescription: true,
	});
	return pick && models[picks.indexOf(pick)];
}

function advice(status: number): string {
	if (status === 401 || status === 403)
		return vscode.l10n.t("Check the API key and model permissions for this provider.");
	if (status === 402) return vscode.l10n.t("Check your account balance and quota.");
	if (status === 429) return vscode.l10n.t("Rate limit reached. Wait before trying again.");
	if (status >= 500) return vscode.l10n.t("The service is unavailable. Try again later.");
	return vscode.l10n.t("Check the model ID, protocol and provider address.");
}

/** No editor context is sent. The Gemini probe validates the stream without displaying or saving its content. */
export async function testModelConnection(provider: ConnectionProvider, node?: unknown): Promise<void> {
	try {
		const model = await selectTarget(provider, node);
		if (!model) return;
		const target = displayLabel(model.id) + " · " + describe(model);
		const confirm = vscode.l10n.t("Test Connection");
		const tools = vscode.l10n.t("Test Tool Calling");
		const choice = await vscode.window.showWarningMessage(
			vscode.l10n.t("Test the connection to {0}?", target),
			{
				modal: true,
				detail: model.toolCalling
					? vscode.l10n.t(
							"Test Connection sends one short request. Test Tool Calling sends up to two requests using a simulated tool. Both tests may incur charges. No tools will run and no chat history or files will be sent."
						)
					: vscode.l10n.t(
							"This sends one short test request and may incur charges. No chat history or files will be sent."
						),
			},
			confirm,
			...(model.toolCalling ? [tools] : [])
		);
		const testTools = model.toolCalling && choice === tools;
		if (choice !== confirm && !testTools) return;
		const status = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				cancellable: true,
				title: vscode.l10n.t("Testing {0}", target),
			},
			async (_, token) => {
				const result = testTools ? await provider.testToolRoute(model, token) : await provider.testRoute(model, token);
				if (token.isCancellationRequested) throw new vscode.CancellationError();
				return result;
			}
		);
		if (status === undefined) {
			await staleSelection();
		} else if (status >= 200 && status < 300) {
			await vscode.window.showInformationMessage(
				testTools
					? vscode.l10n.t("Tool calling succeeded for {0}. The model returned the simulated tool result.", target)
					: vscode.l10n.t("Connection succeeded for {0} (HTTP {1}).", target, status)
			);
		} else {
			const message = vscode.l10n.t("Connection failed for {0} (HTTP {1}). {2}", target, status, advice(status));
			if (status !== 401 && status !== 403) {
				await vscode.window.showErrorMessage(message);
				return;
			}
			const manage = model.deploymentId
				? vscode.l10n.t("Manage deployments and accounts…")
				: vscode.l10n.t("Manage Models");
			if ((await vscode.window.showErrorMessage(message, manage)) === manage) {
				await vscode.commands.executeCommand(
					model.deploymentId ? "genstudio.manageDeployments" : "genstudio.openManageModels"
				);
			}
		}
	} catch (error) {
		// Transport errors can contain credentials, custom URLs or raw provider responses.
		if (error instanceof ToolProbeError) {
			await vscode.window.showErrorMessage(
				error.failure === "signature"
					? vscode.l10n.t("The test tool call is missing a required Gemini thought signature. No tool result was sent.")
					: error.failure === "call"
						? vscode.l10n.t(
								"The model did not return a complete, valid test tool call. Check that the model and protocol support tool calling."
							)
						: vscode.l10n.t(
								"The model did not return the expected test result. Check that the provider accepts tool results and completes the reply."
							)
			);
		} else if (error instanceof RequestTimeoutError) {
			await vscode.window.showErrorMessage(
				vscode.l10n.t(
					"The test timed out after {0} seconds. No request was retried. Try again later.",
					error.timeoutMs / 1000
				)
			);
		} else if (error instanceof StreamParseError) {
			await vscode.window.showErrorMessage(
				vscode.l10n.t(
					"Gemini did not return a complete text reply. Check that the endpoint supports streamGenerateContent with alt=sse."
				)
			);
		} else if (!(error instanceof vscode.CancellationError)) {
			await vscode.window.showErrorMessage(
				vscode.l10n.t("Could not test the connection. Check the provider address, network and proxy settings.")
			);
		}
	}
}
