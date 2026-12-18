import { catalogPolicy, type CatalogPolicy } from "./generated/catalogPolicy.generated";
import type { ModelTransport } from "./types";

interface AgentDefaults {
	readonly preferred?: ModelTransport;
	readonly tools: readonly ModelTransport[];
	readonly origin: "catalog" | "family";
	readonly replay?: CatalogPolicy["replay"];
	readonly warnOnChatTools?: boolean;
	readonly promptCacheKey?: boolean;
}

// Version and variant must match as a pair. A new variant, decision model
// or unqualified GPT name must not inherit the Responses agent profile.
const gptResponses = /^gpt-(?:5\.6-(?:sol|luna|terra)|(?:6|6\.2)-(?:sol|astra)|6\.1-sol|6\.3-astra)$/;
const gptResponsesDefaults: AgentDefaults = {
	preferred: "responses",
	tools: ["responses"],
	origin: "family",
	replay: { transport: "responses", carrier: "responses_output", scope: "all-assistant-messages" },
	warnOnChatTools: true,
	promptCacheKey: true,
};

// These rules only fill gaps in cloud tool metadata. Do not use them to infer
// vision, reasoning replay, or the capabilities of a different protocol.
const families: readonly [RegExp, ModelTransport][] = [
	[/^claude-.+$/i, "anthropic"],
	[/^minimax-m\d+(?:[.-].+)?$/i, "anthropic"],
	[/^(?:kimi-k[23]|deepseek-v4|mimo-v2)(?:[.-].+)?$/i, "openai"],
	[/^qwen3\.6-.+$/i, "openai"],
	[/^glm-5\.(?:1|2|3-flash)$/i, "openai"],
];

export function cloudAgentDefaults(id: string): AgentDefaults | undefined {
	const exact = catalogPolicy(id);
	if (exact?.tools) return { preferred: exact.preferred, tools: exact.tools, origin: "catalog", replay: exact.replay };
	if (gptResponses.test(id)) return gptResponsesDefaults;
	const family = families.find(([pattern]) => pattern.test(id));
	if (family) return { preferred: family[1], tools: [family[1]], origin: "family" };
	return undefined;
}
