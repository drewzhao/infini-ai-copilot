import type { TokenUsage } from "../usageMetrics";
import type { VertexInlineDataPart } from "./vertexTypes";

const standardLevels = ["low", "medium", "high"] as const;
const minimalLevels = ["minimal", ...standardLevels] as const;
const extendedLevels = [...standardLevels, "xhigh"] as const;
type VertexEffort = (typeof minimalLevels)[number] | (typeof extendedLevels)[number];

// Explicit IDs only. New Gemini models can have different controls and modalities.
const nativeModels = new Map<string, readonly VertexEffort[]>([
	["gemini-3.1-flash-lite-preview", minimalLevels],
	["gemini-3.5-flash", minimalLevels],
	["gemini-3.5-flash-lite", minimalLevels],
	["gemini-3.8-flash", standardLevels],
	["gemini-4-argon", standardLevels],
	["gemini-4-hydrogen", extendedLevels],
]);

export function isNativeGeminiModel(modelId: string): boolean {
	return nativeModels.has(modelId);
}

export function vertexEffortLevels(modelId: string): readonly VertexEffort[] {
	return nativeModels.get(modelId) ?? [];
}

export interface VertexThinkingConfig {
	thinkingLevel?: Uppercase<VertexEffort>;
	includeThoughts?: boolean;
}

const wireLevels = { minimal: "MINIMAL", low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH" } as const;

export function vertexThinkingConfig(
	configuration: { reasoningEffort?: string; thinkingMode?: string },
	levels: readonly string[]
): VertexThinkingConfig | undefined {
	if (!levels.length) return undefined;
	const effort = configuration.reasoningEffort;
	// includeThoughts requests summaries. Turning summaries off never disables model reasoning.
	const config: VertexThinkingConfig = { includeThoughts: configuration.thinkingMode !== "disabled" };
	if (effort && levels.includes(effort) && Object.hasOwn(wireLevels, effort)) {
		config.thinkingLevel = wireLevels[effort as VertexEffort];
	}
	return config;
}

const imageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"]);

export function vertexImagePart(mimeType: string, data: Uint8Array): VertexInlineDataPart | undefined {
	const type = mimeType.split(";", 1)[0].trim().toLowerCase();
	const normalized = type === "image/jpg" ? "image/jpeg" : type;
	if (!imageTypes.has(normalized) || !data.byteLength) return undefined;
	return { inlineData: { mimeType: normalized, data: Buffer.from(data).toString("base64") } };
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Each usageMetadata is a cumulative snapshot. Cached input is already part of promptTokenCount. */
export function vertexUsage(usage: unknown): TokenUsage | undefined {
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
	const raw = usage as Record<string, unknown>;
	const prompt = count(raw.promptTokenCount);
	if (prompt === undefined) return undefined;
	const cached = count(raw.cachedContentTokenCount);
	return {
		inputTokens: prompt + (count(raw.toolUsePromptTokenCount) ?? 0),
		outputTokens: (count(raw.candidatesTokenCount) ?? 0) + (count(raw.thoughtsTokenCount) ?? 0),
		...(cached !== undefined && cached <= prompt ? { cachedTokens: cached } : {}),
	};
}
