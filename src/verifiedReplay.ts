import type { ModelRoute, ModelTransport } from "./types";
import { CLOUD_GATEWAY } from "./providerProfile";
import { catalogPolicy } from "./generated/catalogPolicy.generated";

export function replayProtocol(id: string): ModelTransport | undefined {
	return catalogPolicy(id)?.replay?.transport;
}

export function isGenStudioCloudRoute(route: ModelRoute): boolean {
	const base = route.transport === "anthropic" ? CLOUD_GATEWAY : CLOUD_GATEWAY + "/v1";
	const kind = { anthropic: "messages", openai: "chat.completions", responses: "responses", vertex: "generateContent" };
	return route.endpointKind === kind[route.transport] && route.baseUrl.replace(/\/+$/, "") === base;
}
