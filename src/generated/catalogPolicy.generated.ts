// Generated from config/model-profiles.json by scripts/catalog-sync.mjs.
import type { ModelTransport } from "../types";
import type { ReplayCarrier, ReplayScope } from "../reasoningDialect";

export interface CatalogPolicy {
	readonly context: number;
	readonly output?: number;
	readonly preferred?: ModelTransport;
	readonly tools?: readonly ModelTransport[];
	readonly replay?: { readonly transport: ModelTransport; readonly carrier: ReplayCarrier; readonly scope: ReplayScope };
}

export const policies: Readonly<Record<string, CatalogPolicy>> = {
	"deepseek-ocr-2": {"context":8192},
	"deepseek-v4-pro": {"context":1024000,"output":393216,"tools":["openai"],"preferred":"openai","replay":{"transport":"openai","carrier":"reasoning_content","scope":"all-assistant-messages"}},
	"deepseek-v4-pro-0813": {"context":1048576,"output":393216,"tools":["openai"],"preferred":"openai","replay":{"transport":"openai","carrier":"reasoning_content","scope":"all-assistant-messages"}},
	"deepseek-v4.1-flash": {"context":1048576,"output":393216,"tools":["openai"],"preferred":"openai","replay":{"transport":"openai","carrier":"reasoning_content","scope":"all-assistant-messages"}},
	"deepseek-v4.1-flash-1017": {"context":1048576,"output":393216,"tools":["anthropic"],"preferred":"anthropic","replay":{"transport":"anthropic","carrier":"anthropic_thinking_block","scope":"all-assistant-messages"}},
	"deepseek-v4.1-flash-1214": {"context":1048576,"output":393216,"tools":["openai"],"preferred":"openai","replay":{"transport":"openai","carrier":"reasoning_content","scope":"all-assistant-messages"}},
	"glm-5.1": {"context":204800,"output":131072},
	"glm-5.2": {"context":1048576,"output":131072},
	"glm-5.3": {"context":1048576,"output":131072,"tools":["anthropic"],"preferred":"anthropic","replay":{"transport":"anthropic","carrier":"anthropic_thinking_block","scope":"all-assistant-messages"}},
	"glm-5.3-flash": {"context":1048576,"output":131072},
	"glm-5.4": {"context":1048576,"output":131072,"tools":["anthropic","responses"],"preferred":"anthropic","replay":{"transport":"anthropic","carrier":"anthropic_thinking_block","scope":"all-assistant-messages"}},
	"kimi-k2.6": {"context":262144},
	"kimi-k2.7-code": {"context":262144},
	"kimi-k3": {"context":1048576,"tools":["anthropic","openai"],"preferred":"openai","replay":{"transport":"openai","carrier":"reasoning_content","scope":"all-assistant-messages"}},
	"kimi-k3.1-pro": {"context":1048576,"tools":["anthropic","openai"],"preferred":"openai","replay":{"transport":"openai","carrier":"reasoning_content","scope":"all-assistant-messages"}},
	"mimo-v2.6-pro": {"context":1048576,"output":131072,"tools":["openai"],"preferred":"openai","replay":{"transport":"openai","carrier":"reasoning_content","scope":"all-assistant-messages"}},
	"minimax-m2.7": {"context":204800,"output":196608,"tools":["anthropic"],"preferred":"anthropic"},
	"minimax-m4": {"context":1048576,"tools":["anthropic"],"preferred":"anthropic"},
	"qwen3.6-35b-a3b": {"context":262144,"tools":["openai"],"preferred":"openai"},
	"qwen3.8-max": {"context":1048576,"tools":["responses"],"preferred":"responses"},
	"qwen4-max": {"context":1048576,"tools":["openai","anthropic","responses"],"preferred":"openai","replay":{"transport":"openai","carrier":"reasoning_content","scope":"all-assistant-messages"}},
	"xing4.1-preview": {"context":1048576,"output":196608,"tools":["openai"],"preferred":"openai"},
};

export function catalogPolicy(id: string): CatalogPolicy | undefined {
	return Object.hasOwn(policies, id) ? policies[id] : undefined;
}
