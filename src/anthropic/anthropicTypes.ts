/**
 * Anthropic API message format
 * @see https://docs.anthropic.com/en/api/messages
 */

export type AnthropicRole = "user" | "assistant";

export type PromptCacheTtl = "5m" | "1h";

export interface CacheControl {
	type: "ephemeral";
	ttl?: PromptCacheTtl;
}

export interface AnthropicTextBlock {
	type: "text";
	text: string;
	cache_control?: CacheControl;
}

export interface AnthropicImageBlock {
	type: "image";
	source: {
		type: "base64";
		media_type: string;
		data: string;
	};
	cache_control?: CacheControl;
}

export interface AnthropicThinkingBlock {
	type: "thinking";
	thinking: string;
	signature?: string;
}

export interface AnthropicRedactedThinkingBlock {
	type: "redacted_thinking";
	data: string;
}

export interface AnthropicToolUseBlock {
	type: "tool_use";
	id: string;
	name: string;
	input: Record<string, unknown>;
	cache_control?: CacheControl;
}

export interface AnthropicToolResultBlock {
	type: "tool_result";
	tool_use_id: string;
	content: string | AnthropicTextBlock[];
	is_error?: boolean;
	cache_control?: CacheControl;
}

export type AnthropicContentBlock =
	| AnthropicTextBlock
	| AnthropicImageBlock
	| AnthropicThinkingBlock
	| AnthropicRedactedThinkingBlock
	| AnthropicToolUseBlock
	| AnthropicToolResultBlock;

export interface AnthropicMessage {
	role: AnthropicRole;
	content: string | AnthropicContentBlock[];
}

export interface SystemBlock {
	type: "text";
	text: string;
	cache_control?: CacheControl;
}

export interface AnthropicRequestBody {
	model: string;
	cache_control?: CacheControl;
	messages: AnthropicMessage[];
	max_tokens?: number;
	system?: string | SystemBlock[];
	stream?: boolean;
	temperature?: number;
	top_p?: number;
	top_k?: number;
	stop_sequences?: string[];
	metadata?: {
		user_id?: string;
	};
	service_tier?: "auto" | "standard_only";
	thinking?:
		| { type: "enabled"; budget_tokens: number; display?: "summarized" | "omitted" }
		| { type: "adaptive"; display?: "summarized" | "omitted" }
		| { type: "disabled" };
	output_config?: {
		effort?: "low" | "medium" | "high";
	};
	tools?: AnthropicToolDefinition[];
	tool_choice?: AnthropicToolChoice;
}

export interface AnthropicToolDefinition {
	cache_control?: CacheControl;
	name: string;
	description?: string;
	input_schema?: object;
}

export type AnthropicToolChoice =
	| { type: "auto" }
	| { type: "any" }
	| { type: "tool"; name: string }
	| { type: "none" };

export interface AnthropicUsage {
	input_tokens?: number;
	output_tokens?: number;
	output_tokens_details?: { thinking_tokens?: number };
	cache_creation_input_tokens?: number;
	cache_creation?: {
		ephemeral_5m_input_tokens?: number;
		ephemeral_1h_input_tokens?: number;
	};
	cache_read_input_tokens?: number;
}

export interface AnthropicStreamChunk {
	type:
		| "message_start"
		| "content_block_start"
		| "content_block_delta"
		| "content_block_stop"
		| "message_delta"
		| "message_stop"
		| "ping"
		| "error";
	index?: number;
	message?: {
		id: string;
		type: "message";
		role: "assistant";
		content: AnthropicContentBlock[];
		model: string;
		stop_reason?: string;
		stop_sequence?: string;
		usage?: AnthropicUsage;
	};
	content_block?: {
		type: "text" | "thinking" | "redacted_thinking" | "tool_use";
		text?: string;
		thinking?: string;
		signature?: string;
		data?: string;
		id?: string;
		name?: string;
		input?: Record<string, unknown>;
	};
	delta?: {
		stop_reason?: string;
		type?: "text_delta" | "thinking_delta" | "input_json_delta" | "signature_delta";
		text?: string;
		thinking?: string;
		partial_json?: string;
		signature?: string;
	};
	usage?: AnthropicUsage;
	error?: {
		type: string;
		message: string;
	};
}
