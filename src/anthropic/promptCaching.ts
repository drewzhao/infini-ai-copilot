import type { AnthropicMessage, AnthropicRequestBody, CacheControl } from "./anthropicTypes";

export function isClaudeModel(id: string): boolean {
	return /^claude-.+$/i.test(id);
}

const ephemeral: CacheControl = { type: "ephemeral" };

function markLast<T extends { cache_control?: CacheControl }>(blocks: T[]): T[] {
	const copy = blocks.slice();
	const last = copy.length - 1;
	copy[last] = { ...copy[last], cache_control: ephemeral };
	return copy;
}

function legacyCandidate(message: AnthropicMessage, index: number): boolean {
	if (message.role === "user" && index < 2) return true;
	return (
		Array.isArray(message.content) &&
		message.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0) > 1024
	);
}

// The provider builds unmarked blocks. Mark only the wire copy, never the
// history used for replay. Respect any explicit policy supplied by a caller.
export function withPromptCaching(body: AnthropicRequestBody): AnthropicRequestBody {
	const { tools, system, messages } = body;
	if (
		tools?.some((tool) => tool.cache_control) ||
		(Array.isArray(system) && system.some((block) => block.cache_control)) ||
		messages.some(
			(m) => Array.isArray(m.content) && m.content.some((block) => "cache_control" in block && block.cache_control)
		)
	)
		return body;

	const claude = isClaudeModel(body.model);
	const wire = { ...body, messages: messages.slice() };
	// Messages permits four breakpoints across tools, system and history.
	let remaining = 4;
	if (claude && tools?.length) {
		wire.tools = markLast(tools);
		remaining--;
	}
	if (Array.isArray(system) && system.length) {
		wire.system = markLast(system);
		remaining--;
	}
	// Keep the previous user/tool-result boundary addressable even when the
	// next tool batch exceeds the cache's 20-block lookback. Other Messages
	// providers retain their early-user / long-text policy.
	if (claude) remaining = Math.min(remaining, 2);
	for (let i = messages.length - 1; i >= 0 && remaining; i--) {
		const message = messages[i];
		if (claude ? message.role !== "user" : !legacyCandidate(message, i)) continue;
		if (!Array.isArray(message.content)) continue;
		for (let k = message.content.length - 1; k >= 0; k--) {
			const block = message.content[k];
			if (block.type === "thinking" || block.type === "redacted_thinking") continue;
			if (block.type === "text" && !block.text.trim()) continue;
			if (claude && block.type === "tool_use") continue;
			const content = message.content.slice();
			content[k] = { ...block, cache_control: ephemeral };
			wire.messages[i] = { ...message, content };
			remaining--;
			break;
		}
	}
	return wire;
}
