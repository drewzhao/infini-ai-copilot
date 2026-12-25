import assert from "assert/strict";

import {
	applyAnthropicModelConfiguration,
	applyChatCompletionsOutputBudget,
	applyOpenAIModelConfiguration,
	applyVertexModelConfiguration,
	appendModelConfigurationSummaryToTooltip,
	buildGenStudioModelConfigurationSchema,
	resolveGenStudioModelConfiguration,
} from "./modelConfiguration";
import type { GenStudioModelInfo } from "./types";

function modelInfo(overrides: Partial<GenStudioModelInfo> = {}): GenStudioModelInfo {
	return {
		id: "qwen3-32b",
		object: "model",
		created: 0,
		owned_by: "infiniai",
		maxOutputTokens: 8192,
		capabilities: {
			toolCalling: true,
		},
		...overrides,
	};
}

describe("model configuration schema", () => {
	it("creates token and unset-safe thinking controls without unsupported effort", () => {
		const schema = buildGenStudioModelConfigurationSchema(modelInfo(), 8192);

		assert.deepEqual(schema.properties.maxOutputTokens.enum, [0, 1024, 4096, 8192]);
		assert.deepEqual(schema.properties.maxOutputTokens.enumItemLabels, ["Automatic", "1K", "4K", "8K"]);
		assert.equal(schema.properties.maxOutputTokens.default, 0);
		assert.equal(schema.properties.maxOutputTokens.group, undefined);
		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled", "enabled"]);
		assert.deepEqual(schema.properties.thinkingMode.enumItemLabels, ["Automatic", "Disabled", "Enabled"]);
		assert.match(schema.properties.thinkingMode.description ?? "", /confirmed request parameter/);
		assert.doesNotMatch(schema.properties.thinkingMode.enumDescriptions?.join("\n") ?? "", /Best[- ]effort/i);
		assert.equal(schema.properties.thinkingMode.default, "unset");
	});

	it("uses the built-in DeepSeek Anthropic profile to expose supported controls", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "deepseek-v3.2",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"anthropic"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.deepEqual(schema.properties.reasoningEffort.enum, ["unset", "low", "medium", "high"]);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled", "enabled"]);
	});

	it("offers optional effort choices for Flash 1214 without forcing an effort", () => {
		const id = "deepseek-v4.1-flash-1214";
		const schema = buildGenStudioModelConfigurationSchema(modelInfo({ id }), 8192);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled", "enabled"]);
		assert.deepEqual(schema.properties.reasoningEffort.enum, ["unset", "low", "medium", "high", "max"]);
		assert.equal(schema.properties.reasoningEffort.default, "unset");
		const body: Record<string, unknown> = { model: id };
		applyOpenAIModelConfiguration(body, { thinkingMode: "enabled" }, undefined, { useDefaultReasoningEffort: true });
		assert.deepEqual({ ...body }, { model: id, thinking: { type: "enabled" } });
		applyOpenAIModelConfiguration(body, { thinkingMode: "enabled", reasoningEffort: "high" });
		assert.equal(body.reasoning_effort, "high");
		applyOpenAIModelConfiguration(body, { thinkingMode: "disabled", reasoningEffort: "high" });
		assert.deepEqual(body, { model: id, thinking: { type: "disabled" } });
	});

	it("ignores stale K3.1 Pro thinking and Medium choices without overriding valid Chat efforts", () => {
		const id = "kimi-k3.1-pro";
		const schema = buildGenStudioModelConfigurationSchema(modelInfo({ id }), 8192, "openai");
		assert.equal(schema.properties.thinkingMode, undefined);
		assert.deepEqual(schema.properties.reasoningEffort.enum, ["unset", "low", "high", "max"]);
		assert.equal(schema.properties.reasoningEffort.default, "unset");
		for (const thinkingMode of ["enabled", "disabled", undefined] as const) {
			for (const reasoningEffort of ["low", "high", "max", "medium", undefined] as const) {
				const body = { model: id };
				applyOpenAIModelConfiguration(body, { thinkingMode, reasoningEffort }, undefined, {
					useDefaultReasoningEffort: true,
				});
				const supported = reasoningEffort && reasoningEffort !== "medium";
				assert.deepEqual(body, supported ? { model: id, reasoning_effort: reasoningEffort } : { model: id });
			}
		}
	});

	it("uses DeepSeek V4 OpenAI-specific reasoning effort choices", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "deepseek-v4-pro",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"openai"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.deepEqual(schema.properties.reasoningEffort.enum, ["unset", "high", "max"]);
		assert.deepEqual(schema.properties.reasoningEffort.enumItemLabels, ["Automatic", "High", "Max"]);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled", "enabled"]);
	});

	it("uses GLM 5.2 OpenAI-specific reasoning effort choices", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "glm-5.2",
				capabilities: {
					toolCalling: true,
				},
			}),
			131072,
			"openai"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.deepEqual(schema.properties.reasoningEffort.enum, ["unset", "high", "max"]);
		assert.deepEqual(schema.properties.reasoningEffort.enumItemLabels, ["Automatic", "High", "Max"]);
		assert.match(schema.properties.reasoningEffort.description ?? "", /may send reasoning_effort=max/);
		assert.match(schema.properties.reasoningEffort.description ?? "", /ignored while thinking is disabled/);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled", "enabled"]);
		assert.match(schema.properties.thinkingMode.enumDescriptions?.[2] ?? "", /adaptively/);
		assert.match(schema.properties.thinkingMode.enumDescriptions?.[2] ?? "", /without reasoning_content/);
	});

	it("shows only the safe Anthropic disable control for DeepSeek V4 catalog routes", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "deepseek-v4-pro",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"anthropic"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled"]);
		assert.deepEqual(schema.properties.thinkingMode.enumItemLabels, ["Automatic", "Disabled"]);
		assert.match(schema.properties.thinkingMode.enumDescriptions?.[0] ?? "", /safety default/);
	});

	it("does not expose thinking or effort controls for forced DeepSeek R1", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "deepseek-r1",
			}),
			4096,
			"openai"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.equal(schema.properties.thinkingMode, undefined);
	});

	it("shows only the safe Anthropic disable control for manually routed Kimi K2", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "kimi-k2.6",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"anthropic"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled"]);
		assert.deepEqual(schema.properties.thinkingMode.enumItemLabels, ["Automatic", "Disabled"]);
	});

	it("exposes only K3 reasoning effort levels on the OpenAI-compatible route", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "kimi-k3",
				capabilities: {
					toolCalling: true,
				},
			}),
			131072,
			"openai"
		);

		assert.deepEqual(schema.properties.reasoningEffort.enum, ["unset", "low", "high", "max"]);
		assert.deepEqual(schema.properties.reasoningEffort.enumItemLabels, ["Automatic", "Low", "High", "Max"]);
		assert.equal(schema.properties.thinkingMode, undefined);
	});

	it("does not expose thinking or effort controls for forced Kimi K2.7 Code", () => {
		const schema = buildGenStudioModelConfigurationSchema(modelInfo({ id: "kimi-k2.7-code" }), 131072, "openai");

		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.equal(schema.properties.thinkingMode, undefined);
	});

	it("shows Claude adaptive thinking controls without unproven effort controls", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "claude-opus-4-6",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"anthropic"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled", "enabled"]);
		assert.deepEqual(schema.properties.thinkingMode.enumItemLabels, ["Automatic", "Disabled", "Enabled"]);
	});

	it("shows Claude budgeted-thinking controls for non-adaptive extended-thinking model IDs", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "claude-sonnet-4-5-20250929",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"anthropic"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled", "enabled"]);
		assert.deepEqual(schema.properties.thinkingMode.enumItemLabels, ["Automatic", "Disabled", "Enabled"]);
	});

	it("does not expose thinking controls for unknown Claude Anthropic model IDs", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "claude-future-experimental",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"anthropic"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.equal(schema.properties.thinkingMode, undefined);
	});

	it("exposes thinking mode and reasoning effort for confirmed MiMo OpenAI models", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "mimo-v2.5-pro",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"openai"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.deepEqual(schema.properties.reasoningEffort.enum, ["unset", "low", "medium", "high"]);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled", "enabled"]);
	});

	it("shows only the safe disable control for unprobed MiMo OpenAI variants", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "mimo-v2-flash",
				capabilities: {
					toolCalling: true,
				},
			}),
			4096,
			"openai"
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.equal(schema.properties.reasoningEffort, undefined);
		assert.deepEqual(schema.properties.thinkingMode.enum, ["unset", "disabled"]);
	});

	it("does not expose thinking controls for unknown profiles", () => {
		const schema = buildGenStudioModelConfigurationSchema(
			modelInfo({
				id: "custom-frontier-model",
			}),
			4096
		);

		assert.ok(schema.properties.maxOutputTokens);
		assert.equal(schema.properties.thinkingMode, undefined);
	});

	it("can append a model-picker tooltip summary for configurable controls", () => {
		const schema = buildGenStudioModelConfigurationSchema(modelInfo({ id: "deepseek-v3.2" }), 8192, "anthropic");

		const tooltip = appendModelConfigurationSummaryToTooltip("DeepSeek model", schema);

		assert.match(tooltip, /DeepSeek model/);
		assert.match(tooltip, /Configurable in Manage Models: Max output tokens, Reasoning effort, Thinking mode/);
		assert.equal(appendModelConfigurationSummaryToTooltip(tooltip, schema), tooltip);
	});

	it("localizes runtime model-control labels and descriptions", () => {
		const translate = (message: string, ...args: readonly (string | number | boolean)[]) =>
			`zh:${message.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]))}`;
		const schema = buildGenStudioModelConfigurationSchema(modelInfo({ id: "glm-5.2" }), 8192, "openai", translate);

		assert.equal(schema.properties.maxOutputTokens.title, "zh:Max output tokens");
		assert.equal(schema.properties.reasoningEffort.enumItemLabels?.[0], "zh:Automatic");
		assert.equal(schema.properties.thinkingMode.enumItemLabels?.[1], "zh:Disabled");
	});
});

describe("model configuration resolution", () => {
	it("reads modelConfiguration and ignores unknown or default values", () => {
		const result = resolveGenStudioModelConfiguration({
			modelConfiguration: {
				maxOutputTokens: 2048,
				reasoningEffort: "high",
				thinkingMode: "disabled",
				unknown: "ignored",
			},
		} as any);

		assert.deepEqual(result, {
			maxOutputTokens: 2048,
			reasoningEffort: "high",
			thinkingMode: "disabled",
		});
	});

	it("reads fallback configuration and lets modelConfiguration win", () => {
		const result = resolveGenStudioModelConfiguration({
			configuration: {
				maxOutputTokens: 1024,
				reasoningEffort: "low",
			},
			modelConfiguration: {
				reasoningEffort: "medium",
			},
		} as any);

		assert.deepEqual(result, {
			maxOutputTokens: 1024,
			reasoningEffort: "medium",
		});
	});

	it("drops invalid and unset/model-default values", () => {
		const result = resolveGenStudioModelConfiguration({
			modelConfiguration: {
				maxOutputTokens: 0,
				reasoningEffort: "unset",
				thinkingMode: "unset",
			},
		} as any);

		assert.deepEqual(result, {});
	});

	it("keeps default as a backward-compatible unset alias", () => {
		const result = resolveGenStudioModelConfiguration({
			modelConfiguration: {
				reasoningEffort: "default",
				thinkingMode: "default",
			},
		} as any);

		assert.deepEqual(result, {});
	});

	it("drops a persisted output limit that exceeds the current model maximum", () => {
		const result = resolveGenStudioModelConfiguration(
			{
				modelConfiguration: {
					maxOutputTokens: 16384,
					reasoningEffort: "high",
				},
			} as any,
			{ maxOutputTokens: 8192 }
		);

		assert.deepEqual(result, { reasoningEffort: "high" });
	});
});

describe("Chat Completions output budget", () => {
	const dynamic = { context: 1048576, maximum: 262144 };
	const echo = { max_tokens: 32768, _enableThinking: true };
	const prompt = { messages: [{ role: "user", content: "Write a report" }] };
	function budget(fields: Record<string, unknown>, host: Record<string, unknown> = echo, limits = dynamic) {
		const body: Record<string, unknown> = { model: "qwen4-max", ...prompt, ...fields };
		applyChatCompletionsOutputBudget(body, { modelOptions: host }, 32768, 32768, limits);
		return body;
	}

	it("distinguishes the automatic allowance from a deliberate picker cap", () => {
		assert.equal(budget({}).max_tokens, 65536);
		for (const n of [1024, 32768, 65536, 131072, 262144]) {
			assert.equal(budget({ max_tokens: n }).max_tokens, n);
		}
		assert.equal(budget({ max_tokens: 524288 }).max_tokens, dynamic.maximum);
		assert.equal(budget({}, echo, { ...dynamic, maximum: 48000 }).max_tokens, 48000);
	});

	it("does not override unknown callers, explicit host limits, or requests with unpriced inputs", () => {
		for (const host of [
			{},
			{ max_tokens: 32768 },
			{ ...echo, _enableThinking: false },
			{ ...echo, max_tokens: 65536 },
		]) {
			assert.equal(budget({ max_tokens: 262144 }, host).max_tokens, 32768);
		}
		assert.equal(budget({}, { ...echo, max_tokens: 2048 }).max_tokens, 2048);
		assert.equal(budget({}, { ...echo, max_completion_tokens: 8192 }).max_tokens, 8192);
		assert.equal(budget({ max_completion_tokens: 65536 }).max_completion_tokens, 32768);
		for (const messages of [[], [{ content: [{ type: "image_url" }] }], [{ content: null }]]) {
			assert.equal(budget({ messages }).max_tokens, 32768);
		}
		for (const [selected, current] of [
			[16384, 32768],
			[32768, 16384],
		]) {
			const body = { ...prompt, max_tokens: 131072 };
			applyChatCompletionsOutputBudget(body, { modelOptions: echo }, selected, current, dynamic);
			assert.equal(body.max_tokens, 16384);
		}
	});

	it("charges tools and restored UTF-8 reasoning before granting extra tokens", () => {
		const request = {
			model: "qwen4-max",
			max_tokens: 262144,
			messages: [
				{ role: "assistant", content: null, tool_calls: [], reasoning_content: "中".repeat(200000) },
				{ role: "tool", content: "0".repeat(150000) },
			],
			tools: [{ description: "a".repeat(150000) }],
		};
		const bytes = Buffer.byteLength(JSON.stringify(request));
		assert.equal(budget(request).max_tokens, dynamic.context - 16384 - bytes);
		assert.equal(budget({ messages: [{ content: "a".repeat(1048576) }] }).max_tokens, 32768);
	});

	it("bounds the request by both the original selection and the current model policy", () => {
		for (const [selected, current] of [
			[32768, 8192],
			[8192, 32768],
		]) {
			const body = { max_tokens: 131072 };
			applyChatCompletionsOutputBudget(body, {}, selected, current);
			assert.deepEqual(body, { max_tokens: 8192 });
		}
	});

	it("ignores malformed bridge values and never forwards arbitrary model options", () => {
		for (const max_tokens of [undefined, 0, -1024, "2048", 0.5, NaN, Infinity]) {
			const body = { model: "qwen4-max" };
			applyChatCompletionsOutputBudget(body, { modelOptions: { max_tokens, extra: "ignored" } }, 32768, 32768);
			assert.deepEqual(body, { model: "qwen4-max", max_tokens: 32768 });
		}
	});

	it("keeps the stricter limit without duplicating max_completion_tokens and max_tokens", () => {
		const body = { max_completion_tokens: 8192, max_tokens: 4096 };
		applyChatCompletionsOutputBudget(body, { modelOptions: { max_tokens: 1024 } }, 32768, 32768);
		assert.deepEqual(body, { max_completion_tokens: 1024 });
		const standard = { max_tokens: 4096 };
		applyChatCompletionsOutputBudget(standard, { modelOptions: { max_completion_tokens: 512 } }, 32768, 32768);
		assert.deepEqual(standard, { max_tokens: 512 });
	});
});

describe("model configuration request mapping", () => {
	it("maps OpenAI-compatible configuration fields without raw passthrough", () => {
		const body: Record<string, unknown> = { model: "deepseek-v4-pro" };

		applyOpenAIModelConfiguration(body, {
			maxOutputTokens: 2048,
			reasoningEffort: "high",
			thinkingMode: "disabled",
		});

		const rawBody: Record<string, unknown> = body;
		assert.deepEqual(body, {
			model: "deepseek-v4-pro",
			max_tokens: 2048,
			thinking: { type: "disabled" },
		});
		assert.equal(rawBody.maxOutputTokens, undefined);
		assert.equal(rawBody.reasoningEffort, undefined);
		assert.equal(rawBody.thinkingMode, undefined);
	});

	it("leaves DeepSeek V4 reasoning effort unset without an explicit selection", () => {
		const body: Record<string, unknown> = { model: "deepseek-v4-pro" };

		applyOpenAIModelConfiguration(body, {}, undefined, {
			useDefaultReasoningEffort: true,
		});

		assert.deepEqual(body, { model: "deepseek-v4-pro" });
	});

	it("maps DeepSeek V4 OpenAI max reasoning effort", () => {
		const body: Record<string, unknown> = { model: "deepseek-v4-pro" };

		applyOpenAIModelConfiguration(body, {
			reasoningEffort: "max",
		});

		assert.deepEqual(body, {
			model: "deepseek-v4-pro",
			reasoning_effort: "max",
		});
	});

	it("applies GLM 5.2 default max reasoning effort on replay-enabled OpenAI requests", () => {
		const body: Record<string, unknown> = { model: "glm-5.2" };

		applyOpenAIModelConfiguration(body, {}, undefined, {
			useDefaultReasoningEffort: true,
		});

		assert.deepEqual(body, {
			model: "glm-5.2",
			reasoning_effort: "max",
		});
	});

	it("maps GLM 5.2 OpenAI high reasoning effort", () => {
		const body: Record<string, unknown> = { model: "glm-5.2" };

		applyOpenAIModelConfiguration(body, {
			reasoningEffort: "high",
		});

		assert.deepEqual(body, {
			model: "glm-5.2",
			reasoning_effort: "high",
		});
	});

	it("removes GLM 5.2 reasoning effort when thinking is disabled", () => {
		const body: Record<string, unknown> = { model: "glm-5.2" };

		applyOpenAIModelConfiguration(
			body,
			{
				reasoningEffort: "max",
				thinkingMode: "disabled",
			},
			undefined,
			{
				useDefaultReasoningEffort: true,
			}
		);

		assert.deepEqual(body, {
			model: "glm-5.2",
			thinking: { type: "disabled" },
		});
	});

	it("does not send unsupported DeepSeek V4 OpenAI reasoning effort values", () => {
		const body: Record<string, unknown> = { model: "deepseek-v4-pro" };

		applyOpenAIModelConfiguration(body, {
			reasoningEffort: "low",
		});

		assert.deepEqual(body, {
			model: "deepseek-v4-pro",
		});
	});

	it("applies MiMo default reasoning effort on replay-enabled OpenAI requests", () => {
		const body: Record<string, unknown> = { model: "mimo-v2.5-pro" };

		applyOpenAIModelConfiguration(body, {}, undefined, {
			useDefaultReasoningEffort: true,
		});

		assert.deepEqual(body, {
			model: "mimo-v2.5-pro",
			reasoning_effort: "high",
		});
	});

	it("ignores unsupported OpenAI reasoning effort controls", () => {
		const body: Record<string, unknown> = { model: "qwen3-32b" };

		applyOpenAIModelConfiguration(body, {
			reasoningEffort: "high",
			thinkingMode: "disabled",
		});

		assert.deepEqual(body, {
			model: "qwen3-32b",
			enable_thinking: false,
		});
	});

	it("maps explicit thinking enablement when selected", () => {
		const body: Record<string, unknown> = { model: "kimi-k2.6" };

		applyOpenAIModelConfiguration(body, {
			thinkingMode: "enabled",
		});

		assert.deepEqual(body, {
			model: "kimi-k2.6",
			thinking: { type: "enabled" },
		});
	});

	it("applies Kimi K3 default max effort without adding a thinking object", () => {
		const body: Record<string, unknown> = { model: "kimi-k3" };

		applyOpenAIModelConfiguration(body, {}, undefined, {
			useDefaultReasoningEffort: true,
		});

		assert.deepEqual(body, {
			model: "kimi-k3",
			reasoning_effort: "max",
		});
	});

	it("maps explicit Kimi K3 effort and ignores unsupported thinking controls", () => {
		const body: Record<string, unknown> = { model: "kimi-k3" };

		applyOpenAIModelConfiguration(body, {
			reasoningEffort: "low",
			thinkingMode: "disabled",
		});

		assert.deepEqual(body, {
			model: "kimi-k3",
			reasoning_effort: "low",
		});
	});

	it("selects MiniMax split reasoning mode through the request policy", () => {
		const body: Record<string, unknown> = { model: "minimax-m2.7" };

		applyOpenAIModelConfiguration(body, {});

		assert.deepEqual(body, {
			model: "minimax-m2.7",
			reasoning_split: true,
		});
	});

	it("selects MiniMax split reasoning mode for future MiniMax OpenAI-compatible IDs", () => {
		const body: Record<string, unknown> = { model: "minimax-next" };

		applyOpenAIModelConfiguration(body, {});

		assert.deepEqual(body, {
			model: "minimax-next",
			reasoning_split: true,
		});
	});

	it("maps Anthropic DeepSeek effort and thinking controls", () => {
		const body: { model: string; max_tokens?: number; output_config?: { effort: string }; thinking?: unknown } = {
			model: "deepseek-v3.2",
			max_tokens: 2048,
		};

		applyAnthropicModelConfiguration(
			body,
			{
				maxOutputTokens: 4096,
				reasoningEffort: "high",
				thinkingMode: "enabled",
			},
			"deepseek-v3.2"
		);

		assert.deepEqual(body, {
			model: "deepseek-v3.2",
			max_tokens: 4096,
			output_config: { effort: "high" },
		});
	});

	it("offers only Gemini effort levels available on the selected model and route", () => {
		const picker = (id: string) => buildGenStudioModelConfigurationSchema(modelInfo({ id }), 8192, "vertex").properties;
		for (const id of ["gemini-3.1-flash-lite-preview", "gemini-3.5-flash", "gemini-3.5-flash-lite"]) {
			const properties = picker(id);
			assert.deepEqual(properties.reasoningEffort.enum, ["unset", "minimal", "low", "medium", "high"]);
			assert.match(properties.reasoningEffort.enumDescriptions?.[1] ?? "", /thinkingLevel=MINIMAL/);
			assert.equal(properties.thinkingMode, undefined);
		}
		for (const id of ["gemini-3.8-flash", "gemini-4-argon"]) {
			const properties = picker(id);
			assert.deepEqual(properties.reasoningEffort.enum, ["unset", "low", "medium", "high"]);
			assert.equal(properties.reasoningEffort.default, "unset");
			assert.equal(properties.thinkingMode, undefined);
		}
		assert.deepEqual(picker("gemini-4-hydrogen").reasoningEffort.enum, ["unset", "low", "medium", "high", "xhigh"]);
		assert.equal(picker("gemini-unknown").reasoningEffort, undefined);
		assert.equal(
			buildGenStudioModelConfigurationSchema(modelInfo({ id: "gemini-3.5-flash" }), 8192, "responses").properties
				.reasoningEffort,
			undefined
		);
	});
	it("sends native thinking options without clobbering generation controls or leaking stale effort levels", () => {
		const selected = resolveGenStudioModelConfiguration({
			modelConfiguration: { reasoningEffort: "minimal", maxOutputTokens: 4096 },
		} as any);
		const body = { generationConfig: { temperature: 0.2, maxOutputTokens: 1024 } };
		applyVertexModelConfiguration(body, selected, "gemini-3.5-flash");
		assert.deepEqual(body.generationConfig, {
			temperature: 0.2,
			maxOutputTokens: 4096,
			thinkingConfig: { includeThoughts: true, thinkingLevel: "MINIMAL" },
		});
		for (const options of [{}, { reasoningEffort: "minimal" }, { reasoningEffort: "max" }] as const) {
			const alternate = {};
			applyVertexModelConfiguration(alternate, options, "gemini-4-argon");
			assert.deepEqual(alternate, {
				generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" } },
			});
		}
		const unknown = {};
		applyVertexModelConfiguration(unknown, { reasoningEffort: "high" }, "custom-alias");
		assert.deepEqual(unknown, {});
	});
	it("maps Vertex configuration under generationConfig only", () => {
		const body = { generationConfig: { maxOutputTokens: 1024 } };

		applyVertexModelConfiguration(body, {
			maxOutputTokens: 4096,
			reasoningEffort: "high",
			thinkingMode: "disabled",
		});

		assert.deepEqual(body, { generationConfig: { maxOutputTokens: 4096 } });
	});
});
