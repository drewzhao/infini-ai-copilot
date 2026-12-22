import type { AnthropicMessage, AnthropicRequestBody, CacheControl, PromptCacheTtl } from "./anthropicTypes";

export function isClaudeModel(id: string): boolean {
	return /^claude-.+$/i.test(id);
}

function markLast<T extends { cache_control?: CacheControl }>(blocks: T[], marker: CacheControl): T[] {
	const copy = blocks.slice();
	const last = copy.length - 1;
	copy[last] = { ...copy[last], cache_control: marker };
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
export function preparePromptCaching(
	body: AnthropicRequestBody,
	configuredTtl?: unknown
): {
	body: AnthropicRequestBody;
	requestedTtl?: PromptCacheTtl;
} {
	const { tools, system, messages } = body;
	if (
		body.cache_control ||
		tools?.some((tool) => tool.cache_control) ||
		(Array.isArray(system) && system.some((block) => block.cache_control)) ||
		messages.some(
			(m) => Array.isArray(m.content) && m.content.some((block) => "cache_control" in block && block.cache_control)
		)
	)
		return { body };

	const claude = isClaudeModel(body.model);
	// Keep default and non-Claude requests byte-compatible with the original markers.
	const ttl = claude && configuredTtl === "1h" ? "1h" : "5m";
	const marker: CacheControl = ttl === "1h" ? { type: "ephemeral", ttl } : { type: "ephemeral" };
	const wire = { ...body, messages: messages.slice() };
	// Messages permits four breakpoints across tools, system and history.
	let marked = 0;
	if (claude && tools?.length) {
		wire.tools = markLast(tools, marker);
		marked++;
	}
	if (Array.isArray(system) && system.length) {
		wire.system = markLast(system, marker);
		marked++;
	}
	// Keep the previous user/tool-result boundary addressable even when the
	// next tool batch exceeds the cache's 20-block lookback. Other Messages
	// providers retain their early-user / long-text policy.
	const limit = claude ? marked + 2 : 4;
	for (let i = messages.length - 1; i >= 0 && marked < limit; i--) {
		const message = messages[i];
		if (claude ? message.role !== "user" : !legacyCandidate(message, i)) continue;
		if (!Array.isArray(message.content)) continue;
		for (let k = message.content.length - 1; k >= 0; k--) {
			const block = message.content[k];
			if (block.type === "thinking" || block.type === "redacted_thinking") continue;
			if (block.type === "text" && !block.text.trim()) continue;
			if (claude && block.type === "tool_use") continue;
			const content = message.content.slice();
			content[k] = { ...block, cache_control: marker };
			wire.messages[i] = { ...message, content };
			marked++;
			break;
		}
	}
	return claude && marked ? { body: wire, requestedTtl: ttl } : { body: wire };
}
