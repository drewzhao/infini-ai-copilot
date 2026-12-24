import * as vscode from "vscode";
import type { RequestRun, TitlePurpose } from "./requestDiagnostics";

// The BYOK bridge doesn't forward telemetry.source. Match the distinctive
// boundaries of VS Code 1.151's title template, never a short budget alone.
// An unfamiliar shape must keep the normal chat behavior.
export function copilotTitlePurpose(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	options: vscode.ProvideLanguageModelChatResponseOptions
): TitlePurpose | undefined {
	if (options.modelOptions?.max_tokens !== 32 || options.tools?.length || messages.length !== 2) return;
	const [system, user] = messages;
	// System is role 3 on the bridge, absent from stable vscode.d.ts.
	if (Number(system.role) !== 3 || user.role !== vscode.LanguageModelChatMessageRole.User) return;
	const text = (m: vscode.LanguageModelChatRequestMessage) =>
		m.content.length === 1 && m.content[0] instanceof vscode.LanguageModelTextPart ? m.content[0].value : undefined;
	const instruction = text(system);
	if (
		!instruction?.startsWith("You are an expert in crafting ultra-compact titles for chatbot conversations. ") ||
		!instruction.endsWith("Do not wrap the title in quotes or add trailing punctuation.")
	)
		return;
	const prompt = text(user);
	if (prompt?.startsWith("Please write a brief title for the following request:\n\n")) return "title-initial";
	if (prompt?.startsWith("Please write a brief title for the following conversation:\n\n")) return "title-refinement";
}

// The host accepts any nonempty string as a new title. Wait for the terminal
// event so partial text, tool calls and reasoning cannot replace the old one.
export class CopilotTitleBuffer implements vscode.Progress<vscode.LanguageModelResponsePart> {
	private text = "";
	private invalid = false;

	report(part: vscode.LanguageModelResponsePart) {
		if (part instanceof vscode.LanguageModelToolCallPart) this.invalid = true;
		if (this.invalid || !(part instanceof vscode.LanguageModelTextPart)) return;
		if (this.text.length + part.value.length > 2048) this.invalid = true;
		else this.text += part.value;
	}

	deliver(run: RequestRun, progress: vscode.Progress<vscode.LanguageModelResponsePart>) {
		if (this.invalid || !this.text.trim() || !run.canDeliverTitle) {
			run.incomplete();
			return;
		}
		progress.report(new vscode.LanguageModelTextPart(this.text.trim()));
	}
}
