import type { ModelRoute, ModelTransport } from "./types";

// The acceptance suite checks these exact protocol pairs, not model families.
// Add a model only after a real restart test with both ordinary and tool turns.
export const replayBaseline = {
	scope: "all-assistant-messages",
	carriers: { openai: "reasoning_content", anthropic: "anthropic_thinking_block", responses: "responses_output" },
	routes: {
		"kimi-k3": "openai",
		"kimi-k3.1-pro": "openai",
		"deepseek-v4.1-flash-1214": "openai",
		"glm-5.3": "anthropic",
		"glm-5.4": "anthropic",
	},
} as const;

export function testedProtocol(id: string): ModelTransport | undefined {
	return Object.hasOwn(replayBaseline.routes, id)
		? replayBaseline.routes[id as keyof typeof replayBaseline.routes]
		: undefined;
}

export function matchesReplayBaseline(id: string, route: ModelRoute): boolean {
	const base =
		route.transport === "anthropic" ? "https://cloud.infini-ai.com/maas" : "https://cloud.infini-ai.com/maas/v1";
	return (
		route.endpointKind === (route.transport === "anthropic" ? "messages" : "chat.completions") &&
		route.transport === testedProtocol(id) &&
		route.baseUrl.replace(/\/+$/, "") === base
	);
}
