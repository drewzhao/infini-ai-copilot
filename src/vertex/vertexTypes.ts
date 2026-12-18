import type { VertexThinkingConfig } from "./vertexOptions";

/**
 * Gemini GenerateContent protocol (internal transport name: vertex)
 * @see https://ai.google.dev/api/generate-content
 */

export type VertexRole = "user" | "model";

export interface VertexTextPart {
	text: string;
	thought?: boolean;
	thoughtSignature?: string;
}

export interface VertexInlineDataPart {
	inlineData: {
		mimeType: string;
		data: string;
	};
}

export interface VertexFunctionCallPart {
	thoughtSignature?: string;
	functionCall: {
		id?: string;
		name: string;
		args: Record<string, unknown>;
	};
}

export interface VertexFunctionResponsePart {
	functionResponse: {
		id?: string;
		name: string;
		response: {
			name: string;
			content: string | Array<string | { $ref: string }>;
		};
		parts?: Array<{ inlineData: VertexInlineDataPart["inlineData"] & { displayName: string } }>;
	};
}

export type VertexModelPart = VertexTextPart | VertexFunctionCallPart | { thoughtSignature: string };

/** Local callId is the VS Code handle. Only part is serialized on the wire. */
export interface VertexOutput {
	part: VertexModelPart;
	callId?: string;
}
export type VertexPart = VertexModelPart | VertexInlineDataPart | VertexFunctionResponsePart;

export interface VertexContent {
	role: VertexRole;
	parts: VertexPart[];
}

export interface VertexRequestBody {
	continuationToken?: string;
	contents: VertexContent[];
	systemInstruction?: {
		parts: VertexTextPart[];
	};
	generationConfig?: {
		thinkingConfig?: VertexThinkingConfig;
		temperature?: number;
		topP?: number;
		topK?: number;
		candidateCount?: number;
		maxOutputTokens?: number;
		stopSequences?: string[];
		responseMimeType?: string;
	};
	safetySettings?: VertexSafetySettings[];
	tools?: VertexToolDeclaration[];
	toolConfig?: VertexToolConfig;
}

export interface VertexSafetySettings {
	category: string;
	threshold: string;
}

export interface VertexToolDeclaration {
	functionDeclarations: VertexFunctionDeclaration[];
}

export interface VertexFunctionDeclaration {
	name: string;
	description?: string;
	parametersJsonSchema?: object;
}

export interface VertexToolConfig {
	functionCallingConfig: {
		mode: "AUTO" | "ANY" | "NONE";
		allowedFunctionNames?: string[];
	};
}

export interface VertexCandidate {
	continuationToken?: string;
	content?: VertexContent;
	finishReason?: string;
	safetyRatings?: {
		category: string;
		probability: string;
	}[];
	citationMetadata?: {
		citationSources: {
			startIndex: number;
			endIndex: number;
			uri?: string;
			license?: string;
		}[];
	};
}

export interface VertexStreamChunk {
	candidates?: VertexCandidate[];
	promptFeedback?: { blockReason?: string };
	error?: { code?: number; status?: string };
	usageMetadata?: {
		cachedContentTokenCount?: number;
		thoughtsTokenCount?: number;
		toolUsePromptTokenCount?: number;
		promptTokenCount: number;
		candidatesTokenCount: number;
		totalTokenCount: number;
	};
	modelVersion?: string;
}

export interface VertexErrorResponse {
	error: {
		code: number;
		message: string;
		status: string;
		details?: unknown[];
	};
}
