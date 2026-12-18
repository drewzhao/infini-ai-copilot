import type { WorkspaceConfiguration } from "vscode";
import type { ModelTransport, ModelRouteConfig } from "./types";

export const CLOUD_GATEWAY = "https://cloud.infini-ai.com/maas";

// Discovery, Chat and Responses use v1. Gemini's native streaming API uses
// a different version on GenStudio Cloud. Do not change legacy private URLs.
const CLOUD_VERTEX_BASE = CLOUD_GATEWAY + "/v1beta";

function serviceBases(chat: string, messages: string): ProviderProfile["bases"] {
	const vertex = chat === CLOUD_GATEWAY + "/v1" ? CLOUD_VERTEX_BASE : chat;
	return { openai: chat, anthropic: messages, responses: chat, vertex };
}

export const CLOUD_BASES = serviceBases(CLOUD_GATEWAY + "/v1", CLOUD_GATEWAY);

export interface ProviderProfile {
	readonly id: string;
	readonly displayName: string;
	readonly gateway: string;
	readonly discovery: string;
	readonly dashboard: string;
	readonly bases: Record<ModelTransport, string>;
	/** Only an intentionally split, legacy deployment needs this. */
	readonly split: boolean;
	readonly routes?: readonly Pick<ModelRouteConfig, "pattern" | "transport">[];
	readonly legacy?: boolean;
}

export function isCloudProfile(profile: ProviderProfile): boolean {
	return profile.gateway === CLOUD_GATEWAY && !profile.split && profile.discovery === CLOUD_GATEWAY + "/v1/models";
}

export function safeServiceUrl(input: string): string {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new Error("Invalid GenStudio service URL.");
	}
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (
		(url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
		url.username ||
		url.password ||
		input.includes("?") ||
		input.includes("#") ||
		input.includes("\\") ||
		/%(?:2f|5c)/i.test(url.pathname)
	) {
		throw new Error("Use an HTTPS address without credentials, query or fragment. HTTP is allowed only on loopback.");
	}
	return url.href.replace(/\/+$/, "");
}

/** Accept the MaaS gateway root or equivalent OpenAI base, never a single operation. */
export function makeProfile(id: string, displayName: string, base: string): ProviderProfile {
	const normalized = safeServiceUrl(base);
	if (/(?:\/(?:chat\/completions|messages|models|responses)|:(?:stream)?generateContent)$/i.test(normalized))
		throw new Error("Use the gateway root.");
	const gateway = normalized === CLOUD_VERTEX_BASE ? CLOUD_GATEWAY : normalized.replace(/\/v1$/i, "");
	const v1 = gateway + "/v1";
	return {
		id,
		displayName,
		gateway,
		discovery: v1 + "/models",
		dashboard: new URL(gateway).origin,
		bases: serviceBases(v1, gateway),
		split: false,
	};
}

/** Explicit legacy endpoints win over derived siblings until a unified URL is set.
 * Never infer a public sibling for an explicitly configured private service. */
export function defaultProfile(config: WorkspaceConfiguration): ProviderProfile {
	const unified = config.get<string>("gatewayUrl", "").trim();
	if (unified) return makeProfile("default", "GenStudio", unified);
	const custom = (key: string, standard: string) => {
		const setting = config.inspect?.<string>(key);
		const value = config.get<string>(key, "").trim();
		return setting?.globalValue !== undefined || (value && value !== standard) ? value : "";
	};
	const chat = custom("baseUrl", CLOUD_GATEWAY + "/v1");
	const messages = custom("anthropic.baseUrl", CLOUD_GATEWAY);
	const models = custom("modelDiscoveryUrl", "");
	const profile = makeProfile(
		"default",
		"GenStudio",
		chat || messages || models.replace(/\/models\/?$/i, "") || CLOUD_GATEWAY
	);
	const chatBase = chat ? safeServiceUrl(chat) : profile.bases.openai;
	const messagesBase = messages ? safeServiceUrl(messages) : profile.bases.anthropic;
	return {
		...profile,
		legacy: true,
		discovery: models ? safeServiceUrl(models) : chatBase + "/models",
		bases: serviceBases(chatBase, messagesBase),
		split: chatBase !== messagesBase + "/v1",
	};
}
