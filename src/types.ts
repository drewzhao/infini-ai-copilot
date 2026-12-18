/**
 * A single underlying provider (e.g., together, groq) for a model.
 */
export interface HFProvider {
	provider: string;
	status: string;
	supports_tools?: boolean;
	supports_structured_output?: boolean;
	context_length?: number;
}

/**
 * A model entry returned by the Hugging Face router models endpoint.
 */
export interface HFArchitecture {
	input_modalities?: string[];
	output_modalities?: string[];
}

export interface HFModelItem {
	id: string;
	object?: string;
	created?: number;
	owned_by: string;
	configId?: string;
	displayName?: string;
	baseUrl?: string;
	providers?: HFProvider[];
	architecture?: HFArchitecture;
	context_length?: number;
	vision?: boolean;
	max_tokens?: number;
	// OpenAI new standard parameter
	max_completion_tokens?: number;
	reasoning_effort?: string;
	enable_thinking?: boolean;
	thinking_budget?: number;
	// New thinking configuration for Zai provider
	thinking?: ThinkingConfig;
	// Allow null so user can explicitly disable sending this parameter (fall back to provider default)
	temperature?: number | null;
	// Allow null so user can explicitly disable sending this parameter (fall back to provider default)
	top_p?: number | null;
	top_k?: number;
	min_p?: number;
	frequency_penalty?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
	reasoning?: ReasoningConfig;
	/**
	 * Optional family specification for the model. This allows users to specify
	 * the model family (e.g., "gpt-4", "claude-3", "gemini") to enable family-specific
	 * optimizations and behaviors in the Copilot extension. If not specified,
	 * defaults to "oai-compatible".
	 */
	family?: string;

	/**
	 * Extra configuration parameters that can be used for custom functionality.
	 * This allows users to add any additional parameters they might need
	 * without modifying the core interface.
	 */
	extra?: Record<string, unknown>;

	/**
	 * Custom HTTP headers to be sent with every request to this model's provider.
	 * These headers will be merged with the default headers (Authorization, Content-Type, User-Agent).
	 * Example: { "X-API-Version": "v1", "X-Custom-Header": "value" }
	 */
	headers?: Record<string, string>;

	/**
	 * Whether to include reasoning_content in assistant messages sent to the API.
	 * Support deepseek-v3.2 or others.
	 */
	include_reasoning_in_request?: boolean;

	/**
	 * API mode: "openai" for OpenAI-compatible API, "ollama" for Ollama native API.
	 * Default is "openai".
	 */
	apiMode?: "openai" | "ollama" | "anthropic";
}

/**
 * OpenRouter reasoning configuration
 */
export interface ReasoningConfig {
	effort?: string;
	exclude?: boolean;
	max_tokens?: number;
	enabled?: boolean;
}

/**
 * Supplemental model info from the Hugging Face hub API.
 */
// Deprecated: extra model info was previously fetched from the hub API
export interface HFExtraModelInfo {
	id: string;
	pipeline_tag?: string;
}

/**
 * GenStudio model information (standard OpenAI format)
 */
export interface GenStudioModelInfo {
	supportedTransports?: ModelTransport[];
	protocolCapabilities?: Partial<
		Record<ModelTransport, { toolCalling?: boolean; imageInput?: boolean; reasoning?: boolean }>
	>;
	id: string;
	object: string;
	created: number;
	owned_by: string;
	toolCallingMetadataSource?: "api" | "extension";
	displayName?: string;
	version?: string;
	family?: string;
	apiMode?: ModelTransport | "ollama";
	baseUrl?: string;
	endpointKind?: ModelEndpointKind;
	model_type?: string;
	context_length?: number;
	max_output_length?: number;
	max_tokens?: number;
	maxInputTokens?: number;
	maxOutputTokens?: number;
	architecture?: HFArchitecture;
	input_modalities?: string[];
	modalities?: string[];
	vision?: boolean;
	supports_image_in?: boolean;
	detail?: string;
	tooltip?: string;
	capabilities?: {
		toolCalling?: boolean | number;
		imageInput?: boolean;
		codeGeneration?: boolean;
	};
	extra?: Record<string, unknown>;
}

/**
 * GenStudio model listing response (standard OpenAI format)
 */
export interface GenStudioModelResponse {
	object: string;
	data: GenStudioModelInfo[];
}

/**
 * Response envelope for the router models listing.
 */
export interface HFModelsResponse {
	object: string;
	data: HFModelItem[];
}

/**
 * Thinking configuration for Zai provider
 */
export interface ThinkingConfig {
	type?: string;
}

/**
 * Retry configuration for rate limiting
 */
export interface RetryConfig {
	enabled?: boolean;
	max_attempts?: number;
	interval_ms?: number;
	status_codes?: number[];
}

export type ModelTransport = "responses" | "openai" | "anthropic" | "vertex";

export type ModelEndpointKind = "responses" | "chat.completions" | "messages" | "generateContent";

export interface ModelRouteConfig {
	pattern: string;
	transport: ModelTransport;
	baseUrl?: string;
}

export interface ModelRoute {
	deploymentId?: string;
	transport: ModelTransport;
	endpointKind: ModelEndpointKind;
	baseUrl: string;
	source: "user" | "metadata" | "catalog" | "heuristic";
}
