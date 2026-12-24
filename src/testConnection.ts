import * as vscode from "vscode";

import type { GenStudioChatModelProvider, GenStudioModelDescription } from "./provider";
import { RequestRun, type RequestSummary } from "./requestDiagnostics";
import { testProgress } from "./requestReport";
import { ToolProbeError } from "./toolProbe";
import { HttpError, RequestTimeoutError, sanitizeForLog, StreamParseError } from "./utils";
import { formatTransport } from "./views/formatTransport";

type ConnectionProvider = Pick<
	GenStudioChatModelProvider,
	"getModelDescriptions" | "testRoute" | "testToolRoute" | "recordRequest" | "copyDiagnosticReport"
>;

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

function advice({ status, quota }: HttpError): string {
	if (status === 401 || status === 403)
		return vscode.l10n.t("Check the API key and model permissions for this provider.");
	if (quota) return vscode.l10n.t("Check your account balance and quota.");
	if (status === 429) return vscode.l10n.t("Rate limit reached. Wait before trying again.");
	if (status >= 500) return vscode.l10n.t("The service is unavailable. Try again later.");
	return vscode.l10n.t("Check the model ID, protocol and provider address.");
}

// Transport errors can contain credentials, custom URLs or raw provider responses.
function failureMessage(error: unknown, target: string, report: RequestSummary): string {
	if (error instanceof HttpError)
		return vscode.l10n.t("Connection failed for {0} (HTTP {1}). {2}", target, error.status, advice(error));
	if (error instanceof ToolProbeError)
		return error.failure === "signature"
			? vscode.l10n.t("The test tool call is missing a required Gemini thought signature. No tool result was sent.")
			: error.failure === "call"
				? vscode.l10n.t(
						"The model did not return a complete, valid test tool call. Check that the model and protocol support tool calling."
					)
				: vscode.l10n.t(
						"The model did not return the expected test result. Check that the provider accepts tool results and completes the reply."
					);
	if (error instanceof RequestTimeoutError)
		return vscode.l10n.t(
			"{0} No request was retried. Try again later.",
			testProgress(report.attempts.at(-1)) ?? target
		);
	if (error instanceof StreamParseError)
		return vscode.l10n.t(
			"Gemini did not return a complete text reply. Check that the endpoint supports streamGenerateContent with alt=sse."
		);
	return vscode.l10n.t("Could not test the connection. Check the provider address, network and proxy settings.");
}

async function runConfirmedTest(
	provider: ConnectionProvider,
	model: GenStudioModelDescription,
	tools: boolean,
	token: vscode.CancellationToken
) {
	const run = new RequestRun(model.id, tools ? "tool_test" : "connection_test");
	let status: number | undefined;
	try {
		status = tools ? await provider.testToolRoute(model, token, run) : await provider.testRoute(model, token, run);
		if (token.isCancellationRequested) throw new vscode.CancellationError();
		if (status === undefined) return; // Stale selection. No test was sent.
		if (status < 200 || status >= 300) throw new HttpError(status, "", "");
	} catch (error) {
		const report = run.finish(
			error ?? new Error(),
			token.isCancellationRequested || error instanceof vscode.CancellationError
		);
		provider.recordRequest(report);
		return { error, report };
	}
	provider.recordRequest(run.finish());
	return status;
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
		const result = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				cancellable: true,
				title: vscode.l10n.t("Testing {0}", target),
			},
			(_, token) => runConfirmedTest(provider, model, testTools, token)
		);
		if (result === undefined) {
			await staleSelection();
		} else if (typeof result === "number") {
			await vscode.window.showInformationMessage(
				testTools
					? vscode.l10n.t("Tool calling succeeded for {0}. The model returned the simulated tool result.", target)
					: vscode.l10n.t("Connection succeeded for {0} (HTTP {1}).", target, result)
			);
		} else if (result.report.outcome !== "cancelled") {
			const { error, report } = result;
			const copy = vscode.l10n.t("Copy Diagnostic Report");
			const manage = model.deploymentId
				? vscode.l10n.t("Manage deployments and accounts…")
				: vscode.l10n.t("Manage Models");
			const auth = error instanceof HttpError && (error.status === 401 || error.status === 403);
			const choice = await vscode.window.showErrorMessage(
				failureMessage(error, target, report),
				...(auth ? [manage] : []),
				copy
			);
			if (choice === copy) await provider.copyDiagnosticReport(report);
			if (choice === manage) {
				await vscode.commands.executeCommand(
					model.deploymentId ? "genstudio.manageDeployments" : "genstudio.openManageModels"
				);
			}
		}
	} catch (error) {
		if (!(error instanceof vscode.CancellationError)) {
			await vscode.window.showErrorMessage(
				vscode.l10n.t("Could not test the connection. Check the provider address, network and proxy settings.")
			);
		}
	}
}
