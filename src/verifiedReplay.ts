import type { ModelRoute, ModelTransport } from "./types";
import { CLOUD_BASES } from "./providerProfile";
import { cloudAgentDefaults } from "./modelDefaults";

export function replayProtocol(id: string): ModelTransport | undefined {
	return cloudAgentDefaults(id)?.replay?.transport;
}

export function isGenStudioCloudRoute(route: ModelRoute): boolean {
	const base = CLOUD_BASES[route.transport];
	const kind = { anthropic: "messages", openai: "chat.completions", responses: "responses", vertex: "generateContent" };
	return route.endpointKind === kind[route.transport] && route.baseUrl.replace(/\/+$/, "") === base;
}
