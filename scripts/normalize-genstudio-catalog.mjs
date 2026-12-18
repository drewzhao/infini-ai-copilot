// Render the published legacy metadata using runtime fields only.
function pickRuntimeChatModel(model) {
	return {
		name: model.name,
		family: model.family,
		version: model.version,
		created: model.created,
		manufacturer: model.manufacturer,
		maxContextTokens: model.maxContextTokens,
		maxOutputTokens: model.maxOutputTokens,
		apiMode: model.apiMode,
		endpointKind: model.endpointKind,
		detail: model.detail,
		tooltip: model.tooltip,
		capabilities: model.capabilities,
	};
}

function pickRuntimeNonChatModel(model) {
	return {
		name: model.name,
		family: model.family,
		catalogType: model.catalogType,
		reason: model.reason,
	};
}

function pruneUndefined(value) {
	if (Array.isArray(value)) {
		return value.map(pruneUndefined);
	}
	if (!value || typeof value !== "object") {
		return value;
	}
	const result = {};
	for (const [key, child] of Object.entries(value)) {
		if (child !== undefined) {
			result[key] = pruneUndefined(child);
		}
	}
	return result;
}

function stableRecord(items, mapper) {
	return Object.fromEntries(
		[...items]
			.sort((a, b) => a.id.localeCompare(b.id))
			.map((item) => [item.id, pruneUndefined(mapper(item))])
	);
}

function toTs(value) {
	return JSON.stringify(value, null, "\t");
}

export function buildTsOutput(result) {
	const chatRecord = stableRecord(result.chatModels, pickRuntimeChatModel);
	const nonChatRecord = stableRecord(result.nonChatModels, pickRuntimeNonChatModel);
	return `// Generated from the bundled legacy catalog. Run npm run catalog:sync to refresh.

export type BuiltInModelTransport = "openai" | "anthropic" | "vertex";
export type BuiltInEndpointKind = "chat.completions" | "messages" | "generateContent";

export interface BuiltInGenStudioModelCapabilities {
\treadonly toolCalling?: boolean;
\treadonly imageInput?: boolean;
\treadonly codeGeneration?: boolean;
}

export interface BuiltInGenStudioModelMetadata {
\treadonly name?: string;
\treadonly family?: string;
\treadonly version?: string;
\treadonly created?: number;
\treadonly manufacturer?: string;
\treadonly maxContextTokens?: number;
\treadonly maxInputTokens?: number;
\treadonly maxOutputTokens?: number;
\treadonly apiMode?: BuiltInModelTransport;
\treadonly endpointKind?: BuiltInEndpointKind;
\treadonly detail?: string;
\treadonly tooltip?: string;
\treadonly capabilities?: BuiltInGenStudioModelCapabilities;
}

export interface BuiltInGenStudioNonChatModelMetadata {
\treadonly name?: string;
\treadonly family?: string;
\treadonly catalogType?: string;
\treadonly reason?: string;
}

export const BUILT_IN_GENSTUDIO_MODEL_METADATA = ${toTs(chatRecord)} as const satisfies Record<string, BuiltInGenStudioModelMetadata>;

export const BUILT_IN_GENSTUDIO_NON_CHAT_MODELS = ${toTs(nonChatRecord)} as const satisfies Record<string, BuiltInGenStudioNonChatModelMetadata>;
`;
}
