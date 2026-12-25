import * as vscode from "vscode";
import { estimateInputTokens } from "./provideToken";
import { isCompactionInstruction } from "./copilotCompaction";
import { isLocalSummaryInstruction } from "./requestDiagnostics";

export function initStatusBar(context: vscode.ExtensionContext): vscode.StatusBarItem {
	const initial = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	initial.name = vscode.l10n.t("GenStudio input tokens");
	initial.text = "$(symbol-numeric) GenStudio";
	initial.tooltip = vscode.l10n.t("Click to manage models");
	initial.command = "genstudio.openManageModels";
	context.subscriptions.push(initial);
	initial.show();
	return initial;
}

const opusSummarySuffix =
	"IMPORTANT: Do NOT call any tools. Your only task is to generate a text summary of the conversation. Do not attempt to execute any actions or make any tool calls.";

// These markers affect the status bar only. Never use them for history replay.
function background(messages: readonly vscode.LanguageModelChatRequestMessage[], hasTools: boolean) {
	const first = messages[0];
	const last = messages.at(-1);
	if (last?.role !== vscode.LanguageModelChatMessageRole.User) return false;
	// Local uses role 3 for a system message. It isn't in the stable enum.
	const instruction = Number(first.role) === 3 ? first.content[0] : undefined;
	if (!hasTools && instruction instanceof vscode.LanguageModelTextPart) {
		if (
			messages.length === 2 &&
			(instruction.value.startsWith("You are an expert in crafting ultra-compact titles for chatbot conversations.") ||
				instruction.value.startsWith(
					"You are an expert in writing short, catchy, and encouraging progress messages for a coding assistant."
				))
		)
			return true;
		// Local foreground compaction wraps the rendered conversation in a
		// separate summary prompt. Its usage belongs to that prompt alone.
		if (
			instruction.value.startsWith(
				"Your task is to create a comprehensive, detailed summary of the entire conversation"
			) &&
			last.content.some(
				(part) =>
					part instanceof vscode.LanguageModelTextPart &&
					part.value.startsWith(
						"Summarize the conversation history so far, paying special attention to the most recent agent commands and tool results that triggered this summarization."
					) &&
					part.value.trimEnd().endsWith("with special emphasis on the most recent operations.")
			)
		)
			return true;
	}
	return last.content.some((part) => {
		if (!(part instanceof vscode.LanguageModelTextPart)) return false;
		const text = part.value.trim();
		return (
			isCompactionInstruction(text) ||
			isLocalSummaryInstruction(
				text.endsWith(opusSummarySuffix) ? text.slice(0, -opusSummarySuffix.length).trimEnd() : text
			)
		);
	});
}

function renderInput(
	item: vscode.StatusBarItem,
	model: vscode.LanguageModelChatInformation,
	input: number,
	measured: boolean,
	output?: number
) {
	const limit = model.maxInputTokens;
	if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(input) || input < 0) return;
	const percent = (input / limit) * 100;
	const label = measured ? "API" : vscode.l10n.t("Est.");
	const value = input.toLocaleString("en-US");
	const budget = limit.toLocaleString("en-US");
	const lines = [
		model.id,
		measured
			? vscode.l10n.t("API input {0} / {1} tokens", value, budget)
			: vscode.l10n.t("Estimated input {0} / {1} tokens", value, budget),
	];
	if (!measured) lines.push(vscode.l10n.t("The estimate may exclude reasoning restored before sending."));
	if (output !== undefined) lines.push(vscode.l10n.t("API output {0} tokens", output.toLocaleString("en-US")));
	lines.push(vscode.l10n.t("Percentage of the VS Code input budget."), vscode.l10n.t("Click to manage models"));
	item.text = `$(symbol-parameter) ${label} ${percent > 0 && percent < 1 ? "<1" : Math.round(percent)}%`;
	item.tooltip = lines.join("\n");
	item.backgroundColor =
		percent >= 90
			? new vscode.ThemeColor("statusBarItem.errorBackground")
			: percent >= 70
				? new vscode.ThemeColor("statusBarItem.warningBackground")
				: undefined;
	item.show();
}

// One status item per window. A slow response cannot replace the latest chat,
// even when several conversations share a model. Keep no messages in this state.
export class InputStatus {
	private current = 0;
	constructor(private readonly item: vscode.StatusBarItem) {}

	begin(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		tools: readonly vscode.LanguageModelChatTool[] | undefined,
		qwen: boolean
	) {
		let id: number;
		try {
			if (background(messages, !!tools?.length)) return;
			id = ++this.current;
			renderInput(this.item, model, estimateInputTokens(messages, tools, qwen), false);
		} catch {
			// A malformed part or an unavailable status item must not interrupt chat.
			return;
		}
		return (input: number, output?: number) => {
			if (this.current !== id) return;
			try {
				renderInput(this.item, model, input, true, output);
			} catch {
				// The window may have closed while the model was responding.
			}
		};
	}
}
