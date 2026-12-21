import { createHash } from "crypto";
import { replayPrefixes, type ReplayPrefix, stableValue } from "./replayFingerprint";
import type {
	AnthropicContentBlock,
	AnthropicMessage,
	AnthropicRequestBody,
	AnthropicRedactedThinkingBlock,
	AnthropicThinkingBlock,
} from "./anthropic/anthropicTypes";

/** Positions are local metadata. Neither field belongs in an upstream request. */
export type StoredAnthropicThinkingBlock = (AnthropicThinkingBlock | AnthropicRedactedThinkingBlock) & {
	readonly index: number;
	/** UTF-16 offset for VS Code histories that merge streamed text blocks. */
	readonly textOffset?: number;
};

function isPosition(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isStoredAnthropicThinkingBlock(value: unknown): value is StoredAnthropicThinkingBlock {
	if (!value || typeof value !== "object") {
		return false;
	}
	const block = value as Record<string, unknown>;
	if (!isPosition(block.index) || (block.textOffset !== undefined && !isPosition(block.textOffset))) {
		return false;
	}
	if (block.type === "redacted_thinking") {
		return typeof block.data === "string" && block.data.length > 0;
	}
	return (
		block.type === "thinking" &&
		typeof block.thinking === "string" &&
		(block.signature === undefined || typeof block.signature === "string") &&
		(block.thinking.length > 0 || !!block.signature)
	);
}

function historyContent(message: AnthropicMessage): unknown[] {
	const blocks =
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	const content: unknown[] = [];
	for (const block of blocks) {
		switch (block.type) {
			case "text":
				content.push(["text", block.text]);
				break;
			case "tool_use":
				content.push(["tool_use", block.id, block.name, stableValue(block.input)]);
				break;
			case "tool_result":
				content.push([
					"tool_result",
					block.tool_use_id,
					block.is_error,
					typeof block.content === "string" ? block.content : block.content.map((part) => part.text),
				]);
				break;
			case "image":
				content.push(["image", block.source.media_type, block.source.data]);
				break;
		}
	}
	return content;
}

/** Cache breakpoints move between requests. Hash only the visible messages, including tool inputs and results. */
export function anthropicReplayPrefix(
	messages: readonly AnthropicMessage[],
	prefixes?: Map<number, ReplayPrefix>
): ReplayPrefix {
	return replayPrefixes(
		messages,
		(m) => [m.role, historyContent(m)],
		(m) => {
			if (typeof m.content === "string") return m.content;
			return m.content.length === 1 && m.content[0].type === "text" ? m.content[0].text : undefined;
		},
		prefixes
	);
}

export function buildAnthropicReplayHistoryKey(messages: readonly AnthropicMessage[]): string {
	return anthropicReplayPrefix(messages).historyKey;
}

// Claude signatures can depend on the entire prompt. Hash the ordered request
// *before* cache breakpoints move. Include earlier restored blocks, so a missing
// or ambiguous record cannot authorize a later signature from a different prefix.
export function signedMessagesPrefix(context: Pick<AnthropicRequestBody, "tools" | "system" | "tool_choice">) {
	const hash = createHash("sha256")
		.update("claude-signed-v1")
		.update(JSON.stringify([context.tools, context.system, context.tool_choice]));
	return {
		append(message: AnthropicMessage) {
			hash.update(JSON.stringify(message));
		},
		current(): ReplayPrefix {
			const historyKey = hash.copy().digest("hex");
			return { historyKey, toolHistoryKey: historyKey };
		},
	};
}

/** Restore in original order without ever forwarding the local index or copying untrusted extra fields. */
export function restoreAnthropicBlocks(
	visible: readonly AnthropicContentBlock[],
	blocks: readonly StoredAnthropicThinkingBlock[]
): AnthropicContentBlock[] | undefined {
	const result = [...visible];
	let previousIndex = -1;
	for (const block of blocks) {
		if (!isStoredAnthropicThinkingBlock(block) || block.index <= previousIndex) {
			return undefined;
		}
		const index = block.index;
		if (block.textOffset !== undefined) {
			let chars = 0;
			for (let i = 0; i < index; i++) {
				const part = result[i];
				if (!part) {
					return undefined;
				}
				if (part.type !== "text") {
					continue;
				}
				// Split only when the original block boundary lies inside a coalesced text part.
				const split = block.textOffset - chars;
				if (split > 0 && split < part.text.length && i + 1 === index) {
					result.splice(
						i,
						1,
						{ type: "text", text: part.text.slice(0, split) },
						{ ...part, text: part.text.slice(split) }
					);
					chars += split;
				} else {
					chars += part.text.length;
				}
			}
			if (chars !== block.textOffset) {
				return undefined;
			}
		}
		if (index > result.length) {
			return undefined;
		}
		const replay: AnthropicThinkingBlock | AnthropicRedactedThinkingBlock =
			block.type === "redacted_thinking"
				? { type: block.type, data: block.data }
				: {
						type: block.type,
						thinking: block.thinking,
						...(block.signature !== undefined ? { signature: block.signature } : {}),
					};
		result.splice(index, 0, replay);
		previousIndex = index;
	}
	return blocks.length > 0 ? result : undefined;
}
