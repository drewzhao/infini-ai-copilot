import * as vscode from "vscode";

export function formatTransport(transport: string): string {
	switch (transport) {
		case "anthropic":
			return vscode.l10n.t("Anthropic Messages");
		case "openai":
			return vscode.l10n.t("OpenAI Chat Completions");
		case "responses":
			return vscode.l10n.t("OpenAI Responses");
		case "vertex":
			return vscode.l10n.t("Vertex GenerateContent");
		default:
			return transport;
	}
}
