import type { TokenUsage } from "../usageMetrics";
import { computeLanguageModelTokenBudget, computePracticalOutputReserve } from "../tokenBudget";
import type { VertexInlineDataPart } from "./vertexTypes";

const standardLevels = ["low", "medium", "high"] as const;
const minimalLevels = ["minimal", ...standardLevels] as const;
const extendedLevels = [...standardLevels, "xhigh"] as const;
type VertexEffort = (typeof minimalLevels)[number] | (typeof extendedLevels)[number];

interface VertexModel {
	readonly levels: readonly VertexEffort[];
	readonly gemini4?: { readonly automatic: "medium" | "high" };
	readonly agentVerified: boolean;
}

// Documented protocol controls and verified GenStudio Agent support are
// independent. New variants do not inherit either by matching a prefix.
const nativeModels = new Map<string, VertexModel>([
	["gemini-3.1-flash-lite-preview", { levels: minimalLevels, agentVerified: true }],
	["gemini-3.5-flash", { levels: minimalLevels, agentVerified: true }],
	["gemini-3.5-flash-lite", { levels: minimalLevels, agentVerified: true }],
	["gemini-3.8-flash", { levels: standardLevels, agentVerified: true }],
	["gemini-4-argon", { levels: standardLevels, gemini4: { automatic: "medium" }, agentVerified: true }],
	["gemini-4-hydrogen", { levels: extendedLevels, gemini4: { automatic: "high" }, agentVerified: true }],
	["gemini-4-neon", { levels: extendedLevels, gemini4: { automatic: "high" }, agentVerified: false }],
]);

export function isNativeGeminiModel(modelId: string): boolean {
	return nativeModels.has(modelId);
}

export function isVerifiedGeminiModel(modelId: string): boolean {
	return nativeModels.get(modelId)?.agentVerified === true;
}

export function vertexEffortLevels(modelId: string): readonly VertexEffort[] {
	return nativeModels.get(modelId)?.levels ?? [];
}

export function vertexAutomaticEffort(modelId: string): VertexEffort | undefined {
	return nativeModels.get(modelId)?.gemini4?.automatic;
}

export function supportsVertexLongDecode(modelId: string): boolean {
	return !!nativeModels.get(modelId)?.gemini4;
}

// One REST stream includes both generated thoughts and the visible answer.
// https://ai.google.dev/gemini-api/docs/long-decode?generate-content=true
export const GEMINI_STREAM_LIMIT = 65_536;

export function vertexMaxOutputTokens(modelId: string, providerLimit?: number): number | undefined {
	if (!isNativeGeminiModel(modelId)) return providerLimit;
	return providerLimit !== undefined && Number.isFinite(providerLimit) && providerLimit >= 1
		? Math.min(Math.floor(providerLimit), GEMINI_STREAM_LIMIT)
		: GEMINI_STREAM_LIMIT;
}

export function vertexOutputBudget(
	modelId: string,
	contextLength: number,
	providerLimit?: number,
	longDecodeMaxTokens?: number
) {
	const ceiling = vertexMaxOutputTokens(modelId, providerLimit);
	if (!supportsVertexLongDecode(modelId)) return computeLanguageModelTokenBudget(contextLength, ceiling);
	const context = Number.isSafeInteger(contextLength) && contextLength > 0 ? contextLength : 1;
	// Reserve the entire opted-in budget before the host selects its input.
	// Do not infer continuation support from a large context alone.
	const maxOutputTokens =
		(longDecodeMaxTokens === 131_072 || longDecodeMaxTokens === 262_144 || longDecodeMaxTokens === 524_288) &&
		Number.isSafeInteger(providerLimit) &&
		providerLimit !== undefined &&
		providerLimit >= longDecodeMaxTokens &&
		context > longDecodeMaxTokens
			? longDecodeMaxTokens
			: computePracticalOutputReserve(context, ceiling, GEMINI_STREAM_LIMIT);
	return { maxInputTokens: context - maxOutputTokens, maxOutputTokens };
}

export interface VertexThinkingConfig {
	thinkingLevel?: Uppercase<VertexEffort>;
	includeThoughts?: boolean;
}

const wireLevels = { minimal: "MINIMAL", low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH" } as const;

export function vertexThinkingConfig(
	configuration: { reasoningEffort?: string; thinkingMode?: string },
	levels: readonly string[],
	automatic?: VertexEffort
): VertexThinkingConfig | undefined {
	if (!levels.length) return undefined;
	const selected = configuration.reasoningEffort;
	const effort = selected && levels.includes(selected) ? selected : automatic;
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
	const thoughts = count(raw.thoughtsTokenCount);
	return {
		inputTokens: prompt + (count(raw.toolUsePromptTokenCount) ?? 0),
		outputTokens: (count(raw.candidatesTokenCount) ?? 0) + (thoughts ?? 0),
		...(thoughts !== undefined && { reasoningTokens: thoughts }),
		...(cached !== undefined && cached <= prompt ? { cachedTokens: cached } : {}),
	};
}
