import * as vscode from "vscode";
import { qwenTextTokens } from "./qwenTextTokens";

function isPassage(value: string) {
	// Keep short labels and schema fragments on the generic path. A single
	// Chinese sentence can carry as much text as a longer English passage.
	return value.length >= 64 || (value.length >= 8 && /[\u4e00-\u9fff]/.test(value));
}

export function prepareTokenCount(text: string | vscode.LanguageModelChatRequestMessage, qwen = false): number {
	const count = (value: string) => (qwen && isPassage(value) ? qwenTextTokens(value) : estimateTextTokens(value));
	if (typeof text === "string") return count(text);

	let total = 4; // role and structure
	for (const part of text.content) {
		if (part instanceof vscode.LanguageModelTextPart) {
			total += count(part.value);
		} else if (part instanceof vscode.LanguageModelDataPart) {
			total += part.mimeType.startsWith("image/") ? 170 : Math.ceil(part.data.length / 4);
		} else if (part instanceof vscode.LanguageModelToolCallPart) {
			total += count(`${part.name}(${JSON.stringify(part.input)})`);
		} else if (part instanceof vscode.LanguageModelToolResultPart) {
			const content = part.content;
			// A long tool result is sent as plain text, without VS Code's part wrappers.
			if (qwen && Array.isArray(content) && content.every((p) => p instanceof vscode.LanguageModelTextPart)) {
				const plain = content.map((p) => p.value).join("\n");
				if (isPassage(plain)) {
					total += qwenTextTokens(plain);
					continue;
				}
			}
			total += count(typeof content === "string" ? content : JSON.stringify(content));
		}
	}
	return total;
}

export function estimateInputTokens(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	tools: readonly vscode.LanguageModelChatTool[] | undefined,
	qwen: boolean
) {
	let tokens = 0;
	for (const message of messages) tokens += prepareTokenCount(message, qwen);
	if (tools?.length) {
		// Count only the tools attached to this request, not the entire registry.
		const json = JSON.stringify(
			tools.map(({ name, description, inputSchema }) => ({
				type: "function",
				function: { name, description, parameters: inputSchema },
			}))
		);
		tokens += qwen ? qwenTextTokens(json) : Math.ceil(json.length / 4);
	}
	return tokens;
}

export function estimateTextTokens(text: string): number {
	const chineseChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
	const englishWords = (text.match(/\b[a-zA-Z]+\b/g) || []).length;
	const symbols = text.length - chineseChars - englishWords;
	return Math.ceil(chineseChars * 1.5 + englishWords + symbols * 0.5);
}
