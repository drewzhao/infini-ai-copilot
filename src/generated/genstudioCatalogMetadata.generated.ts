// Generated from the bundled legacy catalog. Run npm run catalog:sync to refresh.

export type BuiltInModelTransport = "openai" | "anthropic" | "vertex";
export type BuiltInEndpointKind = "chat.completions" | "messages" | "generateContent";

export interface BuiltInGenStudioModelCapabilities {
	readonly toolCalling?: boolean;
	readonly imageInput?: boolean;
	readonly codeGeneration?: boolean;
}

export interface BuiltInGenStudioModelMetadata {
	readonly name?: string;
	readonly family?: string;
	readonly version?: string;
	readonly created?: number;
	readonly manufacturer?: string;
	readonly maxContextTokens?: number;
	readonly maxInputTokens?: number;
	readonly maxOutputTokens?: number;
	readonly apiMode?: BuiltInModelTransport;
	readonly endpointKind?: BuiltInEndpointKind;
	readonly detail?: string;
	readonly tooltip?: string;
	readonly capabilities?: BuiltInGenStudioModelCapabilities;
}

export interface BuiltInGenStudioNonChatModelMetadata {
	readonly name?: string;
	readonly family?: string;
	readonly catalogType?: string;
	readonly reason?: string;
}

export const BUILT_IN_GENSTUDIO_MODEL_METADATA = {
	"baichuan-m2-32b": {
		"name": "baichuan-m2-32b",
		"family": "baichuan-m2",
		"version": "2025-08-14T02:45:38Z",
		"created": 1755139538,
		"manufacturer": "百川",
		"maxContextTokens": 65536,
		"maxOutputTokens": 8192,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "百川 · 医疗能力世界第一",
		"tooltip": "baichuan-m2-32b\nProvider: 百川 · 大语言模型\nCapabilities: Text\nContext: 65,536 tokens\nMax output: 8,192 tokens\nPromotion: 医疗能力世界第一\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"deepseek-ocr-2": {
		"name": "deepseek-ocr-2",
		"family": "deepseek-ocr",
		"version": "2026-02-02T10:50:34Z",
		"created": 1770029434,
		"manufacturer": "DeepSeek",
		"maxContextTokens": 8192,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "DeepSeek · Vision · 最新开源",
		"tooltip": "deepseek-ocr-2\nProvider: DeepSeek · 多模态模型\nCapabilities: Text, Vision\nContext: 8,192 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": true,
			"codeGeneration": false
		}
	},
	"deepseek-r1": {
		"name": "deepseek-r1",
		"family": "deepseek-r1",
		"version": "2025-07-23T13:08:16Z",
		"created": 1753276096,
		"manufacturer": "DeepSeek",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "DeepSeek · Tools · 0528升级版",
		"tooltip": "deepseek-r1\nProvider: DeepSeek · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 32,768 tokens\nPromotion: 0528升级版\nDeepSeek-R1是由深度求索最新开源的推理模型，该模型在 RL 之前引入了冷启动数据，解决了通过大规模强化学习（RL）进行训练的DeepSeek-R1-Zero 模型遇到的诸如无休止的重复、可读性差以及语言混杂等挑战，并进一步提升推理性能，在数学、代码和推理任务上的表现与 OpenAI-o1 不相上下。\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"deepseek-r1-distill-qwen-32b": {
		"name": "deepseek-r1-distill-qwen-32b",
		"family": "deepseek-r1",
		"version": "2025-01-20T16:00:00Z",
		"created": 1737388800,
		"manufacturer": "Deepseek",
		"maxContextTokens": 32768,
		"maxOutputTokens": 8192,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "Deepseek · 最新开源",
		"tooltip": "deepseek-r1-distill-qwen-32b\nProvider: Deepseek · 大语言模型\nCapabilities: Text\nContext: 32,768 tokens\nMax output: 8,192 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"deepseek-v3": {
		"name": "deepseek-v3",
		"family": "deepseek-v3",
		"version": "2025-07-23T13:03:54Z",
		"created": 1753275834,
		"manufacturer": "DeepSeek",
		"maxContextTokens": 131072,
		"maxOutputTokens": 16384,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "DeepSeek · 0324升级版",
		"tooltip": "deepseek-v3\nProvider: DeepSeek · 大语言模型\nCapabilities: Text\nContext: 131,072 tokens\nMax output: 16,384 tokens\nPromotion: 0324升级版\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"deepseek-v3.1": {
		"name": "deepseek-v3.1",
		"family": "deepseek-v3.1",
		"version": "2025-08-26T10:17:50Z",
		"created": 1756203470,
		"manufacturer": "Deepseek",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "Deepseek · Code · Tools · deepseek-v3.1-terminus",
		"tooltip": "deepseek-v3.1\nProvider: Deepseek · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 131,072 tokens\nMax output: 32,768 tokens\nPromotion: deepseek-v3.1-terminus\n===deepseek-v3.1-terminus\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"deepseek-v3.1-terminus": {
		"name": "deepseek-v3.1-terminus",
		"family": "deepseek-v3.1",
		"version": "2025-09-23T02:16:34Z",
		"created": 1758593794,
		"manufacturer": "Deepseek",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "Deepseek · Code · Tools",
		"tooltip": "deepseek-v3.1-terminus\nProvider: Deepseek · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 131,072 tokens\nMax output: 32,768 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"deepseek-v3.2": {
		"name": "deepseek-v3.2",
		"family": "deepseek-v3.2",
		"version": "2025-12-02T06:57:57Z",
		"created": 1764658677,
		"manufacturer": "DeepSeek",
		"maxContextTokens": 131072,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "DeepSeek · Code · Embeddings · Tools · Claude-compatible · 最新开源",
		"tooltip": "deepseek-v3.2\nProvider: DeepSeek · 大语言模型\nCapabilities: Text, Code, Embeddings, Tools\nContext: 131,072 tokens\nEndpoint: Claude兼容\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"deepseek-v3.2-exp": {
		"name": "deepseek-v3.2-exp",
		"family": "deepseek-v3.2",
		"version": "2025-09-29T15:10:07Z",
		"created": 1759158607,
		"manufacturer": "Deepseek",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "Deepseek · Code · Tools · 性价比之王",
		"tooltip": "deepseek-v3.2-exp\nProvider: Deepseek · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 131,072 tokens\nMax output: 32,768 tokens\nPromotion: 性价比之王\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"deepseek-v3.2-thinking": {
		"name": "deepseek-v3.2-thinking",
		"family": "deepseek-v3.2",
		"version": "2025-12-02T07:33:19Z",
		"created": 1764660799,
		"manufacturer": "DeepSeek",
		"maxContextTokens": 131072,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "DeepSeek · Code · Tools · Claude-compatible · 思考模式",
		"tooltip": "deepseek-v3.2-thinking\nProvider: DeepSeek · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 131,072 tokens\nEndpoint: Claude兼容\nPromotion: 思考模式\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"deepseek-v4-flash": {
		"name": "deepseek-v4-flash",
		"family": "deepseek-v4",
		"version": "2026-04-24T11:33:36Z",
		"created": 1777030416,
		"manufacturer": "Deepseek",
		"maxContextTokens": 1024000,
		"maxOutputTokens": 393216,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "Deepseek · Claude-compatible",
		"tooltip": "deepseek-v4-flash\nProvider: Deepseek · 大语言模型\nContext: 1,024,000 tokens\nMax output: 393,216 tokens\nEndpoint: Claude兼容\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"deepseek-v4-pro": {
		"name": "deepseek-v4-pro",
		"family": "deepseek-v4",
		"version": "2026-04-24T11:32:31Z",
		"created": 1777030351,
		"manufacturer": "Deepseek",
		"maxContextTokens": 1024000,
		"maxOutputTokens": 393216,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "Deepseek · Claude-compatible",
		"tooltip": "deepseek-v4-pro\nProvider: Deepseek · 大语言模型\nContext: 1,024,000 tokens\nMax output: 393,216 tokens\nEndpoint: Claude兼容\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"glm-4.5": {
		"name": "glm-4.5",
		"family": "glm-4.5",
		"version": "2025-07-24T02:51:52Z",
		"created": 1753325512,
		"manufacturer": "智谱",
		"maxContextTokens": 131072,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "智谱 · 最新开源",
		"tooltip": "glm-4.5\nProvider: 智谱 · 大语言模型\nCapabilities: Text\nContext: 131,072 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"glm-4.5-air": {
		"name": "glm-4.5-air",
		"family": "glm-4.5",
		"version": "2025-07-24T02:55:27Z",
		"created": 1753325727,
		"manufacturer": "智谱",
		"maxContextTokens": 131072,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "智谱 · 最新开源",
		"tooltip": "glm-4.5-air\nProvider: 智谱 · 大语言模型\nCapabilities: Text\nContext: 131,072 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"glm-4.5v": {
		"name": "glm-4.5v",
		"family": "glm-4.5",
		"version": "2025-08-11T02:50:48Z",
		"created": 1754880648,
		"manufacturer": "智谱",
		"maxContextTokens": 65536,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "智谱 · Tools · Vision · 最新开源",
		"tooltip": "glm-4.5v\nProvider: 智谱 · 多模态模型\nCapabilities: Text, Tools, Vision\nContext: 65,536 tokens\nPromotion: 最新开源\ntgest\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": true,
			"codeGeneration": false
		}
	},
	"glm-4.6": {
		"name": "glm-4.6",
		"family": "glm-4.6",
		"version": "2025-09-30T02:02:12Z",
		"created": 1759197732,
		"manufacturer": "智谱",
		"maxContextTokens": 204800,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "智谱 · Code · Tools",
		"tooltip": "glm-4.6\nProvider: 智谱 · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 204,800 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"glm-4.6v": {
		"name": "glm-4.6v",
		"family": "glm-4.6",
		"version": "2025-12-10T02:14:07Z",
		"created": 1765332847,
		"manufacturer": "智谱",
		"maxContextTokens": 131072,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "智谱 · Tools · Vision",
		"tooltip": "glm-4.6v\nProvider: 智谱 · 多模态模型\nCapabilities: Tools, Vision\nContext: 131,072 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": true,
			"codeGeneration": false
		}
	},
	"glm-4.7": {
		"name": "glm-4.7",
		"family": "glm-4.7",
		"version": "2025-12-23T02:52:02Z",
		"created": 1766458322,
		"manufacturer": "智谱",
		"maxContextTokens": 204800,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "智谱 · Code · Tools",
		"tooltip": "glm-4.7\nProvider: 智谱 · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 204,800 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"glm-5": {
		"name": "glm-5",
		"family": "glm-5",
		"version": "2026-04-02T02:10:17Z",
		"created": 1775095817,
		"manufacturer": "智谱",
		"maxContextTokens": 204800,
		"maxOutputTokens": 131072,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "智谱 · Code · Tools",
		"tooltip": "glm-5\nProvider: 智谱 · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 204,800 tokens\nMax output: 131,072 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"glm-5.1": {
		"name": "glm-5.1",
		"family": "glm-5",
		"version": "2026-04-08T00:58:45Z",
		"created": 1775609925,
		"manufacturer": "智谱",
		"maxContextTokens": 204800,
		"maxOutputTokens": 131072,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "智谱 · Code · Tools · 最新开源",
		"tooltip": "glm-5.1\nProvider: 智谱 · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 204,800 tokens\nMax output: 131,072 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"gpt-oss-120b": {
		"name": "gpt-oss-120b",
		"family": "gpt-oss",
		"version": "2025-08-06T02:53:24Z",
		"created": 1754448804,
		"manufacturer": "OpenAI",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "OpenAI · 抢先体验",
		"tooltip": "gpt-oss-120b\nProvider: OpenAI · 大语言模型\nCapabilities: Text\nContext: 131,072 tokens\nMax output: 32,768 tokens\nPromotion: 抢先体验\ngpt\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"kimi-k2-thinking": {
		"name": "kimi-k2-thinking",
		"family": "kimi-k2",
		"version": "2026-01-08T17:09:39Z",
		"created": 1767892179,
		"manufacturer": "月之暗面",
		"maxContextTokens": 262144,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "月之暗面 · Code · Tools",
		"tooltip": "kimi-k2-thinking\nProvider: 月之暗面 · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 262,144 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"kimi-k2.5": {
		"name": "kimi-k2.5",
		"family": "kimi-k2",
		"version": "2026-04-02T02:09:19Z",
		"created": 1775095759,
		"manufacturer": "月之暗面",
		"maxContextTokens": 262144,
		"maxOutputTokens": 65536,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "月之暗面 · Code · Tools · Vision · Claude-compatible · 最新开源",
		"tooltip": "kimi-k2.5\nProvider: 月之暗面 · 多模态模型\nCapabilities: Text, Code, Tools, Vision\nContext: 262,144 tokens\nMax output: 65,536 tokens\nEndpoint: Claude兼容\nPromotion: 最新开源\n正式\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": true,
			"codeGeneration": true
		}
	},
	"kimi-k2.6": {
		"name": "kimi-k2.6",
		"family": "kimi-k2",
		"version": "2026-04-17T07:41:22Z",
		"created": 1776411682,
		"manufacturer": "月之暗面",
		"maxContextTokens": 262144,
		"maxOutputTokens": 131072,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "月之暗面 · Code · Tools · Vision · Claude-compatible · 最新开源",
		"tooltip": "kimi-k2.6\nProvider: 月之暗面 · 大语言模型\nCapabilities: Text, Code, Tools, Vision\nContext: 262,144 tokens\nMax output: 131,072 tokens\nEndpoint: Claude兼容\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": true,
			"codeGeneration": true
		}
	},
	"megrez-3b-instruct": {
		"name": "megrez-3b-instruct",
		"family": "megrez-3b",
		"version": "2024-12-16T01:00:00Z",
		"created": 1734310800,
		"manufacturer": "无问芯穹",
		"maxContextTokens": 32768,
		"maxOutputTokens": 4096,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "无问芯穹 · 无穹自研",
		"tooltip": "megrez-3b-instruct\nProvider: 无问芯穹 · 大语言模型\nCapabilities: Text\nContext: 32,768 tokens\nMax output: 4,096 tokens\nPromotion: 无穹自研\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"mimo-v2-pro": {
		"name": "mimo-v2-pro",
		"family": "mimo-v2",
		"version": "2026-04-15T09:49:21Z",
		"created": 1776246561,
		"manufacturer": "小米",
		"maxContextTokens": 262144,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "小米 · Claude-compatible",
		"tooltip": "mimo-v2-pro\nProvider: 小米 · 大语言模型\nContext: 262,144 tokens\nEndpoint: Claude兼容\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"mimo-v2.5-pro": {
		"name": "mimo-v2.5-pro",
		"family": "mimo-v2.5",
		"version": "2026-04-27T02:44:46Z",
		"created": 1777257886,
		"manufacturer": "小米",
		"maxContextTokens": 262144,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "小米 · Claude-compatible",
		"tooltip": "mimo-v2.5-pro\nProvider: 小米 · 大语言模型\nContext: 262,144 tokens\nEndpoint: Claude兼容\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"minimax-m2.1": {
		"name": "minimax-m2.1",
		"family": "minimax-m2",
		"version": "2025-12-24T02:31:47Z",
		"created": 1766543507,
		"manufacturer": "MiniMax",
		"maxContextTokens": 204800,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "MiniMax · Code · Tools · Claude-compatible · 最新开源",
		"tooltip": "minimax-m2.1\nProvider: MiniMax · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 204,800 tokens\nEndpoint: Claude兼容\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"minimax-m2.5": {
		"name": "minimax-m2.5",
		"family": "minimax-m2",
		"version": "2026-02-12T01:55:31Z",
		"created": 1770861331,
		"manufacturer": "Minimax",
		"maxContextTokens": 204800,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "Minimax · Code · Tools · Claude-compatible · 最新开源",
		"tooltip": "minimax-m2.5\nProvider: Minimax · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 204,800 tokens\nEndpoint: Claude兼容\nPromotion: 最新开源\nminimax-m2.5 生产用\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"minimax-m2.7": {
		"name": "minimax-m2.7",
		"family": "minimax-m2",
		"version": "2026-03-17T06:01:42Z",
		"created": 1773727302,
		"manufacturer": "Minimax",
		"maxContextTokens": 204800,
		"apiMode": "anthropic",
		"endpointKind": "messages",
		"detail": "Minimax · Claude-compatible",
		"tooltip": "minimax-m2.7\nProvider: Minimax · 大语言模型\nCapabilities: Text\nContext: 204,800 tokens\nEndpoint: Claude兼容\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"pro-deepseek-r1": {
		"name": "pro-deepseek-r1",
		"family": "deepseek-r1",
		"version": "2025-07-01T03:39:14Z",
		"created": 1751341154,
		"manufacturer": "DeepSeek",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "DeepSeek · 【包并发】0528升级版",
		"tooltip": "pro-deepseek-r1\nProvider: DeepSeek · 大语言模型\nCapabilities: Text\nContext: 131,072 tokens\nMax output: 32,768 tokens\nPromotion: 【包并发】0528升级版\n用于专属测试。\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"pro-deepseek-v3": {
		"name": "pro-deepseek-v3",
		"family": "deepseek-v3",
		"version": "2025-07-01T03:39:02Z",
		"created": 1751341142,
		"manufacturer": "DeepSeek",
		"maxContextTokens": 131072,
		"maxOutputTokens": 16384,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "DeepSeek · 【包并发】0324升级版",
		"tooltip": "pro-deepseek-v3\nProvider: DeepSeek · 大语言模型\nCapabilities: Text\nContext: 131,072 tokens\nMax output: 16,384 tokens\nPromotion: 【包并发】0324升级版\n包并发实例\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-14b": {
		"name": "qwen3-14b",
		"family": "qwen3",
		"version": "2025-04-28T23:48:33Z",
		"created": 1745884113,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 8192,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools · 最新开源",
		"tooltip": "qwen3-14b\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 8,192 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-235b-a22b": {
		"name": "qwen3-235b-a22b",
		"family": "qwen3",
		"version": "2025-04-28T23:39:53Z",
		"created": 1745883593,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 8192,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools",
		"tooltip": "qwen3-235b-a22b\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 8,192 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-235b-a22b-instruct-2507": {
		"name": "qwen3-235b-a22b-instruct-2507",
		"family": "qwen3",
		"version": "2025-07-22T23:12:19Z",
		"created": 1753225939,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 16384,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools · 0527升级版",
		"tooltip": "qwen3-235b-a22b-instruct-2507\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 16,384 tokens\nPromotion: 0527升级版\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-30b-a3b": {
		"name": "qwen3-30b-a3b",
		"family": "qwen3",
		"version": "2025-04-28T23:45:27Z",
		"created": 1745883927,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 8192,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools · 最新开源",
		"tooltip": "qwen3-30b-a3b\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 8,192 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-32b": {
		"name": "qwen3-32b",
		"family": "qwen3",
		"version": "2025-04-28T23:47:13Z",
		"created": 1745884033,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 8192,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools · 最新开源",
		"tooltip": "qwen3-32b\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 8,192 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-8b": {
		"name": "qwen3-8b",
		"family": "qwen3",
		"version": "2025-04-28T23:50:00Z",
		"created": 1745884200,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 8192,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools · 最新开源",
		"tooltip": "qwen3-8b\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 8,192 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-coder-480b-a35b-instruct": {
		"name": "qwen3-coder-480b-a35b-instruct",
		"family": "qwen3-coder",
		"version": "2025-07-23T02:08:58Z",
		"created": 1753236538,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Code · Tools · 最强Coder",
		"tooltip": "qwen3-coder-480b-a35b-instruct\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Code, Tools\nContext: 131,072 tokens\nMax output: 32,768 tokens\nPromotion: 最强Coder\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": true
		}
	},
	"qwen3-next-80b-a3b-instruct": {
		"name": "qwen3-next-80b-a3b-instruct",
		"family": "qwen3-next",
		"version": "2025-09-12T08:39:01Z",
		"created": 1757666341,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools",
		"tooltip": "qwen3-next-80b-a3b-instruct\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 32,768 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-next-80b-a3b-thinking": {
		"name": "qwen3-next-80b-a3b-thinking",
		"family": "qwen3-next",
		"version": "2025-09-12T08:41:19Z",
		"created": 1757666479,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools",
		"tooltip": "qwen3-next-80b-a3b-thinking\nProvider: 通义千问 · 大语言模型\nCapabilities: Text, Tools\nContext: 131,072 tokens\nMax output: 32,768 tokens\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": false,
			"codeGeneration": false
		}
	},
	"qwen3-vl-235b-a22b-instruct": {
		"name": "qwen3-vl-235b-a22b-instruct",
		"family": "qwen3-vl",
		"version": "2025-09-28T06:09:34Z",
		"created": 1759039774,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools · Vision · 最新开源",
		"tooltip": "qwen3-vl-235b-a22b-instruct\nProvider: 通义千问 · 多模态模型\nCapabilities: Text, Tools, Vision\nContext: 131,072 tokens\nMax output: 32,768 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": true,
			"codeGeneration": false
		}
	},
	"qwen3-vl-235b-a22b-thinking": {
		"name": "qwen3-vl-235b-a22b-thinking",
		"family": "qwen3-vl",
		"version": "2025-09-28T06:11:21Z",
		"created": 1759039881,
		"manufacturer": "通义千问",
		"maxContextTokens": 131072,
		"maxOutputTokens": 32768,
		"apiMode": "openai",
		"endpointKind": "chat.completions",
		"detail": "通义千问 · Tools · Vision · 最新开源",
		"tooltip": "qwen3-vl-235b-a22b-thinking\nProvider: 通义千问 · 多模态模型\nCapabilities: Tools, Vision\nContext: 131,072 tokens\nMax output: 32,768 tokens\nPromotion: 最新开源\nBilling: 限免 · 后付费 · 按小时结算",
		"capabilities": {
			"toolCalling": true,
			"imageInput": true,
			"codeGeneration": false
		}
	}
} as const satisfies Record<string, BuiltInGenStudioModelMetadata>;

export const BUILT_IN_GENSTUDIO_NON_CHAT_MODELS = {
	"bge-m3": {
		"name": "bge-m3",
		"family": "bge-m3",
		"catalogType": "向量模型",
		"reason": "Catalog type 向量模型 is not a VS Code chat model"
	},
	"bge-reranker-v2-m3": {
		"name": "bge-reranker-v2-m3",
		"family": "bge-reranker",
		"catalogType": "重排序模型",
		"reason": "Catalog type 重排序模型 is not a VS Code chat model"
	},
	"doubao-seedream-4-0-250828": {
		"name": "doubao-seedream-4-0-250828",
		"family": "doubao-seedream",
		"catalogType": "生图大模型",
		"reason": "Catalog type 生图大模型 is not a VS Code chat model"
	},
	"doubao-seedream-5-0-260128": {
		"name": "seedream-5.0-lite",
		"family": "doubao-seedream",
		"catalogType": "生图大模型",
		"reason": "Catalog type 生图大模型 is not a VS Code chat model"
	},
	"hailuo": {
		"name": "hailuo",
		"family": "hailuo",
		"catalogType": "视频大模型",
		"reason": "Catalog type 视频大模型 is not a VS Code chat model"
	},
	"jina-embeddings-v2-base-code": {
		"name": "jina-embeddings-v2-base-code",
		"family": "jina-embeddings",
		"catalogType": "向量模型",
		"reason": "Catalog type 向量模型 is not a VS Code chat model"
	},
	"jina-embeddings-v2-base-zh": {
		"name": "jina-embeddings-v2-base-zh",
		"family": "jina-embeddings",
		"catalogType": "向量模型",
		"reason": "Catalog type 向量模型 is not a VS Code chat model"
	},
	"seedance-1.0": {
		"name": "seedance-1.0",
		"family": "seedance-1.0",
		"catalogType": "视频大模型",
		"reason": "Catalog type 视频大模型 is not a VS Code chat model"
	},
	"vidu": {
		"name": "vidu",
		"family": "vidu",
		"catalogType": "视频大模型",
		"reason": "Catalog type 视频大模型 is not a VS Code chat model"
	}
} as const satisfies Record<string, BuiltInGenStudioNonChatModelMetadata>;
