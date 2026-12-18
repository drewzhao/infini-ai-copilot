import type { GenStudioModelInfo, ModelTransport } from "./types";

export const GENSTUDIO_CHAT_MODEL_TYPES = ["大语言模型", "多模态模型"] as const;
export const GENSTUDIO_NON_CHAT_MODEL_TYPES = [
	"生图大模型",
	"视频大模型",
	"向量模型",
	"重排序模型",
	"决策模型",
] as const;

export type GenStudioModelTypeClassification = "chat" | "non-chat" | "unknown";

export interface NormalizedGenStudioModelsResponse {
	readonly models: GenStudioModelInfo[];
	readonly rawModelCount: number;
	readonly malformedModelCount: number;
	readonly duplicateModelCount: number;
}

export interface GenStudioChatModelSelection {
	readonly models: GenStudioModelInfo[];
	readonly nonChatModelCount: number;
	readonly unknownModelTypeCount: number;
	readonly liveOutputLimitCount: number;
}

export type GenStudioModelsResponseNormalization =
	| { readonly ok: true; readonly value: NormalizedGenStudioModelsResponse }
	| { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const normalized = value.trim();
	return normalized || undefined;
}

function positiveInteger(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
		return undefined;
	}
	return Math.floor(value);
}

function booleanValue(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function nonNegativeInteger(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return 0;
	}
	return Math.floor(value);
}

function listEnvelope(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	if (value.object === "list" && Array.isArray(value.data)) {
		return value;
	}
	if (isRecord(value.data) && value.data.object === "list" && Array.isArray(value.data.data)) {
		return value.data;
	}
	return undefined;
}

const transports = new Map<string, ModelTransport>([
	["chat-completions", "openai"],
	["responses", "responses"],
	["messages", "anthropic"],
	["generate-content", "vertex"],
]);

function supportedTransports(value: unknown): ModelTransport[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const known = new Set<ModelTransport>();
	for (const key of value) {
		const transport = typeof key === "string" ? transports.get(key) : undefined;
		if (transport) known.add(transport);
	}
	return known.size ? Array.from(known) : undefined;
}

function protocolCapabilities(value: unknown): GenStudioModelInfo["protocolCapabilities"] {
	if (!isRecord(value)) return undefined;
	const caps: NonNullable<GenStudioModelInfo["protocolCapabilities"]> = {};
	for (const [key, transport] of transports) {
		const row = value[key];
		if (!isRecord(row)) continue;
		const toolCalling = booleanValue(row.tool_calling);
		const imageInput = booleanValue(row.image_input);
		const reasoning = booleanValue(row.reasoning);
		if (toolCalling !== undefined || imageInput !== undefined || reasoning !== undefined) {
			caps[transport] = {
				...(toolCalling !== undefined && { toolCalling }),
				...(imageInput !== undefined && { imageInput }),
				...(reasoning !== undefined && { reasoning }),
			};
		}
	}
	return Object.keys(caps).length ? caps : undefined;
}

const fallbackPriority: readonly ModelTransport[] = ["openai", "anthropic", "responses", "vertex"];

/** Positive hints only. Explicit user routes bypass automatic selection. */
export function chooseSupportedTransport(model: GenStudioModelInfo, preferred: ModelTransport): ModelTransport {
	const available = model.supportedTransports;
	if (!available?.length || available.includes(preferred)) return preferred;
	const candidates = fallbackPriority.filter((transport) => available.includes(transport));
	const tools = (transport: ModelTransport) => model.protocolCapabilities?.[transport]?.toolCalling;
	return (
		candidates.find((t) => tools(t) === true) ??
		candidates.find((t) => tools(t) !== false) ??
		candidates[0] ??
		preferred
	);
}

function strings(value: unknown): string[] | undefined {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
}

function normalizeModel(value: unknown): GenStudioModelInfo | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const id = nonEmptyString(value.id);
	if (!id || value.object !== "model") {
		return undefined;
	}

	const maxOutputLength =
		positiveInteger(value.max_output_length) ??
		positiveInteger(value.max_tokens) ??
		positiveInteger(value.maxOutputTokens);

	const capabilities = isRecord(value.capabilities) ? value.capabilities : {};
	const tool = capabilities.toolCalling ?? capabilities.tool_calling;
	const image = booleanValue(capabilities.imageInput ?? capabilities.image_input);
	const apiMode = value.apiMode;
	// Copy only descriptive data. Discovery must not supply a credential
	// destination, request headers, internally normalized fields, or provenance.
	return {
		supportedTransports: supportedTransports(value.supported_protocols),
		protocolCapabilities: protocolCapabilities(value.protocol_capabilities),
		capabilities: {
			...((typeof tool === "boolean" || (typeof tool === "number" && Number.isFinite(tool))) && { toolCalling: tool }),
			...(image !== undefined && { imageInput: image }),
			...(typeof capabilities.codeGeneration === "boolean" && { codeGeneration: capabilities.codeGeneration }),
		},
		family: nonEmptyString(value.family),
		version: nonEmptyString(value.version),
		displayName: nonEmptyString(value.displayName),
		apiMode:
			apiMode === "openai" || apiMode === "anthropic" || apiMode === "vertex" || apiMode === "responses"
				? apiMode
				: undefined,
		vision: booleanValue(value.vision),
		input_modalities: strings(value.input_modalities),
		modalities: strings(value.modalities),
		architecture: isRecord(value.architecture)
			? { input_modalities: strings(value.architecture.input_modalities) }
			: undefined,
		id,
		object: "model",
		created: nonNegativeInteger(value.created),
		owned_by: typeof value.owned_by === "string" ? value.owned_by.trim() : "",
		model_type: nonEmptyString(value.model_type),
		context_length: positiveInteger(value.context_length),
		max_output_length: maxOutputLength,
		max_tokens: maxOutputLength,
		maxOutputTokens: maxOutputLength,
		supports_image_in: booleanValue(value.supports_image_in),
	};
}

export function normalizeGenStudioModelsResponse(value: unknown): GenStudioModelsResponseNormalization {
	const envelope = listEnvelope(value);
	if (!envelope) {
		return {
			ok: false,
			error: 'Unexpected models response structure: expected object "list" with a data array',
		};
	}

	const rows = envelope.data as unknown[];
	const models: GenStudioModelInfo[] = [];
	const seenIds = new Set<string>();
	let malformedModelCount = 0;
	let duplicateModelCount = 0;

	for (const row of rows) {
		const model = normalizeModel(row);
		if (!model) {
			malformedModelCount++;
			continue;
		}
		if (seenIds.has(model.id)) {
			duplicateModelCount++;
			continue;
		}
		seenIds.add(model.id);
		models.push(model);
	}

	return {
		ok: true,
		value: {
			models,
			rawModelCount: rows.length,
			malformedModelCount,
			duplicateModelCount,
		},
	};
}

export function classifyGenStudioModelType(modelType: string | undefined): GenStudioModelTypeClassification {
	if ((GENSTUDIO_CHAT_MODEL_TYPES as readonly string[]).includes(modelType ?? "")) {
		return "chat";
	}
	if ((GENSTUDIO_NON_CHAT_MODEL_TYPES as readonly string[]).includes(modelType ?? "")) {
		return "non-chat";
	}
	return "unknown";
}

export function selectGenStudioChatModels(models: readonly GenStudioModelInfo[]): GenStudioChatModelSelection {
	const selected: GenStudioModelInfo[] = [];
	let nonChatModelCount = 0;
	let unknownModelTypeCount = 0;
	let liveOutputLimitCount = 0;

	for (const model of models) {
		switch (classifyGenStudioModelType(model.model_type)) {
			case "chat":
				selected.push(model);
				if (positiveInteger(model.max_output_length) !== undefined) {
					liveOutputLimitCount++;
				}
				break;
			case "non-chat":
				nonChatModelCount++;
				break;
			case "unknown":
				unknownModelTypeCount++;
				break;
		}
	}

	return {
		models: selected,
		nonChatModelCount,
		unknownModelTypeCount,
		liveOutputLimitCount,
	};
}

export function formatGenStudioModelType(modelType: string | undefined): string | undefined {
	switch (modelType) {
		case "大语言模型":
			return "Large language model";
		case "多模态模型":
			return "Multimodal model";
		case "生图大模型":
			return "Image generation model";
		case "视频大模型":
			return "Video generation model";
		case "向量模型":
			return "Embedding model";
		case "决策模型":
			return "Decision model";
		case "重排序模型":
			return "Reranker model";
		default:
			return modelType?.trim() || undefined;
	}
}

export function resolveGenStudioModelVersion(model: Pick<GenStudioModelInfo, "created" | "version">): string {
	if (model.version?.trim()) {
		return model.version.trim();
	}
	const created = positiveInteger(model.created);
	return created === undefined ? "1.0.0" : created.toString();
}
