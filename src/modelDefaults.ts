import { catalogPolicy, type CatalogPolicy } from "./generated/catalogPolicy.generated";
import type { ModelTransport } from "./types";
import { isNativeGeminiModel, isVerifiedGeminiModel } from "./vertex/vertexOptions";

interface AgentDefaults {
	readonly preferred?: ModelTransport;
	readonly tools: readonly ModelTransport[];
	readonly imageInput?: readonly ModelTransport[];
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

// Gemini family names also cover image generators and deployment-specific
// variants. Limit Agent capabilities to native routes of the reviewed IDs.
const geminiDefaults: AgentDefaults = {
	preferred: "vertex",
	tools: ["vertex"],
	imageInput: ["vertex"],
	origin: "family",
	replay: { transport: "vertex", carrier: "vertex_parts", scope: "all-assistant-messages" },
};

// Reuse the signed Messages adapter across reviewed Claude families. Keep
// tool eligibility separate: neither a future ID nor a dated alias proves
// that it accepts the same thinking controls and signature format.
const signedClaudeModels = new Set([
	"claude-fable-5",
	"claude-fable-5-1",
	"claude-opus-5",
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"claude-opus-4-6",
	"claude-opus-4-7",
	"claude-opus-4-8",
	"claude-sonnet-4-6",
]);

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
	if (signedClaudeModels.has(id))
		return {
			preferred: "anthropic",
			tools: ["anthropic"],
			origin: "family",
			replay: { transport: "anthropic", carrier: "anthropic_thinking_block", scope: "all-assistant-messages" },
		};
	// Avoid inferring vision from a generic multimodal label when image
	// recognition is unreliable. Explicit endpoint capabilities still win.
	if (id === "gemini-4-argon") return { ...geminiDefaults, imageInput: [] };
	if (isVerifiedGeminiModel(id)) return geminiDefaults;
	// A known Gemini API schema does not establish Agent or image support.
	if (isNativeGeminiModel(id)) return { preferred: "vertex", tools: [], imageInput: [], origin: "family" };
	const family = families.find(([pattern]) => pattern.test(id));
	if (family) return { preferred: family[1], tools: [family[1]], origin: "family" };
	return undefined;
}
