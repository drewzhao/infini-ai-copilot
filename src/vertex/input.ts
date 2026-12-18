import * as vscode from "vscode";
import { OpenaiApi } from "../openai/openaiApi";
import type { ChatMessageContent, OpenAIChatMessage } from "../openai/openaiTypes";
import { collectToolResultText, isToolResultPart, mapRole } from "../utils";
import { vertexHistory } from "./codec";
import { vertexImagePart } from "./vertexOptions";

// Keep images in the visible projection until the request is assembled. The
// replay fingerprint hashes each data URL, so a changed screenshot cannot
// recover the signature of an answer to an earlier screenshot.
function visibleContent(parts: readonly unknown[], tool: boolean, allowImages: boolean): string | ChatMessageContent[] {
	const content: ChatMessageContent[] = [];
	let text: string[] = [];
	function flush() {
		const value = text.join(tool ? "" : "\n");
		if (value) content.push({ type: "text", text: value });
		text = [];
	}
	for (const part of parts) {
		if (part instanceof vscode.LanguageModelTextPart) {
			text.push(part.value);
		} else if (part instanceof vscode.LanguageModelDataPart) {
			const mime = part.mimeType.split(";", 1)[0].trim().toLowerCase();
			if (mime.startsWith("image/")) {
				if (!allowImages) throw new Error("This Gemini model does not accept images. Select a model with image input.");
				const image = vertexImagePart(mime, part.data)?.inlineData;
				if (!image || (tool && !["image/png", "image/jpeg", "image/webp"].includes(image.mimeType)))
					throw new Error("Unsupported Gemini image. Use PNG, JPEG or WebP.");
				flush();
				content.push({ type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } });
			} else if (tool && ["text/plain", "text/markdown", "application/json"].includes(mime)) {
				text.push(new TextDecoder().decode(part.data));
			} else if (tool && mime !== "cache_control") {
				throw new Error("Unsupported Gemini tool data. Use text, PNG, JPEG or WebP.");
			}
		} else if (tool) {
			text.push(collectToolResultText({ content: [part] }));
		}
	}
	if (!content.length) return text.join(tool ? "" : "\n");
	flush();
	return content;
}

export function projectGeminiHistory(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	allowImages: boolean
) {
	const projection = new OpenaiApi();
	const history: OpenAIChatMessage[] = [];
	for (const message of messages) {
		if (mapRole(message) !== "user") {
			// Match the existing assistant projection used for signature lookup.
			history.push(...projection.convertMessages([message], { includeReasoningInRequest: false }));
			continue;
		}
		const userParts = [];
		let hasResults = false;
		for (const part of message.content) {
			if (isToolResultPart(part)) {
				history.push({
					role: "tool",
					tool_call_id: part.callId,
					content: visibleContent(part.content ?? [], true, allowImages),
				});
				hasResults = true;
			} else userParts.push(part);
		}
		const content = visibleContent(userParts, false, allowImages);
		if (typeof content === "string" && !content.trim()) {
			if (!hasResults) throw new Error("Empty Gemini user message. Enter a prompt or attach an image.");
		} else history.push({ role: "user", content });
	}
	return vertexHistory(history);
}
