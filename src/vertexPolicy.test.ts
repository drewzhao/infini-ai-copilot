import assert from "assert/strict";
import { applyVertexModelConfiguration, buildGenStudioModelConfigurationSchema } from "./modelConfiguration";
import { resolveModelPolicy, type PolicySettings } from "./modelPolicy";
import type { GenStudioModelInfo, ModelRoute } from "./types";
import {
	isNativeGeminiModel,
	isVerifiedGeminiModel,
	vertexAutomaticEffort,
	vertexOutputBudget,
} from "./vertex/vertexOptions";
import type { VertexRequestBody } from "./vertex/vertexTypes";

const route: ModelRoute = {
	transport: "vertex",
	endpointKind: "generateContent",
	baseUrl: "https://cloud.infini-ai.com/maas/v1beta",
	source: "catalog",
};
const settings: PolicySettings = {
	tools: {},
	images: {},
	disabled: [],
	enabledReplay: [],
	explicitDisable: false,
};
function row(id: string): GenStudioModelInfo {
	return { id, object: "model", created: 1, owned_by: "", context_length: 1_024_000, max_output_length: 1_024_000 };
}
const flash = ["gemini-3.1-flash-lite-preview", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.8-flash"];
const fourth = ["gemini-4-argon", "gemini-4-hydrogen", "gemini-4-neon"];

describe("native Gemini model policy", () => {
	it("separates known generation controls from verified Agent and image support", () => {
		for (const id of [...flash, ...fourth]) {
			const model = { ...row(id), model_type: "多模态模型" };
			const policy = resolveModelPolicy(model, model, route, settings);
			const verified = id !== "gemini-4-neon";
			assert.equal(isNativeGeminiModel(id), true, id);
			assert.equal(isVerifiedGeminiModel(id), verified, id);
			assert.equal(policy.tools.enabled, verified, id);
			assert.equal(policy.hasReplayProfile, verified, id);
			assert.equal(policy.imageInput, verified && id !== "gemini-4-argon", id);
		}
		const neon = { ...row("gemini-4-neon"), protocolCapabilities: { vertex: { imageInput: true, toolCalling: true } } };
		const declared = resolveModelPolicy(neon, neon, route, settings);
		assert.equal(declared.toolsOrigin, "api-protocol");
		assert.equal(declared.imageOrigin, "api-protocol");
		assert.equal(declared.hasReplayProfile, false);
	});

	it("caps ordinary requests and the picker at one stream while respecting a smaller provider limit", () => {
		for (const id of [...flash, ...fourth]) {
			for (const limit of [1_024_000, 65_536, 8_192]) {
				const model = { ...row(id), max_output_length: limit };
				const policy = resolveModelPolicy(model, model, route, settings);
				const max = Math.min(65_536, limit);
				const output = Math.min(max, flash.includes(id) ? 32_768 : 65_536);
				assert.equal(policy.providerMaxOutput, max, id);
				assert.deepEqual(policy.budget, { maxInputTokens: 1_024_000 - output, maxOutputTokens: output }, id);
				const picker = buildGenStudioModelConfigurationSchema(model, limit, "vertex").properties.maxOutputTokens;
				assert.equal(picker.maximum, max);
				assert.equal(picker.enum?.at(-1), max);
			}
		}
	});

	it("sets Gemini 4 defaults explicitly, admits supported overrides and ignores stale ones", () => {
		for (const id of fourth) {
			const argon = id === "gemini-4-argon";
			const level = argon ? "medium" : "high";
			assert.equal(vertexAutomaticEffort(id), level);
			const picker = buildGenStudioModelConfigurationSchema(row(id), 65_536, "vertex").properties.reasoningEffort;
			assert.equal(picker.enum?.includes("xhigh"), !argon);
			assert.match(picker.enumDescriptions?.[0] ?? "", new RegExp("thinkingLevel=" + level.toUpperCase()));
			for (const reasoningEffort of [undefined, "minimal", "max", "xhigh", "low"] as const) {
				const body: Pick<VertexRequestBody, "generationConfig"> = {};
				applyVertexModelConfiguration(body, { reasoningEffort }, id);
				const expected = reasoningEffort === "low" || (!argon && reasoningEffort === "xhigh") ? reasoningEffort : level;
				assert.equal(body.generationConfig?.thinkingConfig?.thinkingLevel, expected.toUpperCase());
			}
		}
		for (const id of flash) assert.equal(vertexAutomaticEffort(id), undefined);
	});

	it("reserves the enabled combined output without widening per-request options", () => {
		for (const id of fourth) {
			const model = row(id);
			for (const limit of [131_072, 262_144, 524_288]) {
				const policy = resolveModelPolicy(model, model, route, { ...settings, longDecodeMaxTokens: limit });
				assert.deepEqual(policy.budget, { maxInputTokens: 1_024_000 - limit, maxOutputTokens: limit });
				assert.equal(policy.providerMaxOutput, 65_536);
				const body = { generationConfig: { maxOutputTokens: policy.budget.maxOutputTokens } };
				applyVertexModelConfiguration(body, {}, id);
				assert.equal(body.generationConfig.maxOutputTokens, limit);
				applyVertexModelConfiguration(body, { maxOutputTokens: 8_192 }, id);
				assert.equal(body.generationConfig.maxOutputTokens, 8_192);
			}
		}
	});

	it("requires a supported setting, a reported output limit and space for the prompt", () => {
		const id = "gemini-4-neon";
		for (const choice of [undefined, 0, 65_536, 100_000, 1_024_000, NaN, Infinity]) {
			assert.equal(vertexOutputBudget(id, 1_024_000, 1_024_000, choice).maxOutputTokens, 65_536);
		}
		for (const limit of [undefined, NaN, Infinity, 65_536, 131_072]) {
			assert.equal(vertexOutputBudget(id, 1_024_000, limit, 262_144).maxOutputTokens, 65_536);
		}
		for (const raw of [
			{ ...row(id), context_length: undefined },
			{ ...row(id), max_output_length: undefined },
		]) {
			const policy = resolveModelPolicy(raw, row(id), route, { ...settings, longDecodeMaxTokens: 131_072 });
			assert.equal(policy.budget.maxOutputTokens, 65_536);
		}
		const smaller = { ...row(id), max_output_length: 4_096, context_length: 32_768 };
		const policy = resolveModelPolicy(smaller, row(id), route, { ...settings, longDecodeMaxTokens: 131_072 });
		assert.equal(policy.providerMaxOutput, 4_096);
		assert.deepEqual(policy.budget, { maxInputTokens: 28_672, maxOutputTokens: 4_096 });
		assert.equal(vertexOutputBudget(id, 262_144, 1_024_000, 262_144).maxOutputTokens, 65_536);
		assert.equal(vertexOutputBudget(id, 8_192, 1_024_000, 131_072).maxOutputTokens, 2_048);
	});

	it("does not apply Gemini 4 budgeting to other protocols, Flash, or aliases", () => {
		const chat: ModelRoute = {
			...route,
			transport: "openai",
			endpointKind: "chat.completions",
			baseUrl: "https://cloud.infini-ai.com/maas/v1",
		};
		const model = row("gemini-4-hydrogen");
		const policy = resolveModelPolicy(model, model, chat, { ...settings, longDecodeMaxTokens: 262_144 });
		assert.equal(policy.providerMaxOutput, 1_024_000);
		assert.equal(policy.budget.maxOutputTokens, 32_768);
		for (const id of [...flash, "gemini-4-alias", "gemini-4-neon-preview"]) {
			assert.equal(vertexOutputBudget(id, 1_024_000, 1_024_000, 262_144).maxOutputTokens, 32_768);
		}
	});
});
