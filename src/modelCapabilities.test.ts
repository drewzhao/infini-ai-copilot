import assert from "assert/strict";

import {
	DEFAULT_TOOL_CALLING_MODEL_PATTERNS,
	resolveImageInputCapability,
	resolveToolCallingCapability,
	resolveToolCallingCapabilityDecision,
	VERIFIED_IMAGE_INPUT_MODEL_PATTERNS,
	VERIFIED_TOOL_CALLING_MODEL_PATTERNS,
} from "./modelCapabilities";

describe("resolveImageInputCapability", () => {
	it("returns false when disablePatterns matches (even if metadata says vision)", () => {
		const result = resolveImageInputCapability(
			{ id: "kimi-k2.5", vision: true },
			{ disablePatterns: ["kimi-k2.5"], enablePatterns: ["kimi-k2.5"] }
		);
		assert.equal(result, false);
	});

	it("returns true when enablePatterns matches (wildcards supported)", () => {
		const result = resolveImageInputCapability({ id: "kimi-k2.5" }, { enablePatterns: ["kimi-*"] });
		assert.equal(result, true);
	});

	it("returns true when model has explicit vision: true", () => {
		const result = resolveImageInputCapability({ id: "some-model", vision: true });
		assert.equal(result, true);
	});

	it("uses explicit image-input flags and treats a negative as authoritative", () => {
		assert.equal(resolveImageInputCapability({ id: "some-model", supports_image_in: true }), true);
		assert.equal(resolveImageInputCapability({ id: "some-model", capabilities: { imageInput: true } }), true);
		assert.equal(
			resolveImageInputCapability({
				id: "some-model",
				vision: true,
				supports_image_in: false,
				model_type: "多模态模型",
			}),
			false
		);
	});

	it("treats explicit vision: false as authoritative over name heuristics", () => {
		const result = resolveImageInputCapability({ id: "some-model-vision", vision: false });
		assert.equal(result, false);
	});

	it("returns true when architecture.input_modalities includes image", () => {
		const result = resolveImageInputCapability({
			id: "some-model",
			architecture: { input_modalities: ["text", "image"] },
		});
		assert.equal(result, true);
	});

	it("recognizes GenStudio multimodal rows and the exact verified K3 fallback", () => {
		const config = { verifiedPatterns: VERIFIED_IMAGE_INPUT_MODEL_PATTERNS };

		assert.equal(resolveImageInputCapability({ id: "catalog-model", model_type: "多模态模型" }, config), true);
		assert.equal(resolveImageInputCapability({ id: "kimi-k3" }, config), true);
		assert.equal(resolveImageInputCapability({ id: "kimi-k3-preview" }, config), false);
		assert.equal(resolveImageInputCapability({ id: "kimi-k3", supports_image_in: false }, config), false);
		assert.equal(
			resolveImageInputCapability(
				{ id: "kimi-k3", supports_image_in: true },
				{ ...config, disablePatterns: ["kimi-k3"] }
			),
			false
		);
	});

	it("does not advertise images based only on a model name (-vision / -vl- / glm*v)", () => {
		assert.equal(resolveImageInputCapability({ id: "foo-vision" }), false);
		assert.equal(resolveImageInputCapability({ id: "bar-vl-1" }), false);
		assert.equal(resolveImageInputCapability({ id: "glm4.6v" }), false);
	});

	it("returns false when no signals match", () => {
		const result = resolveImageInputCapability({ id: "text-only-model" });
		assert.equal(result, false);
	});
});

describe("resolveToolCallingCapability", () => {
	it("uses explicit boolean and numeric metadata", () => {
		assert.equal(resolveToolCallingCapability({ id: "tools", capabilities: { toolCalling: true } }), true);
		assert.equal(resolveToolCallingCapability({ id: "no-tools", capabilities: { toolCalling: false } }), false);
		assert.equal(resolveToolCallingCapability({ id: "numeric", capabilities: { toolCalling: 1 } }), true);
		assert.equal(resolveToolCallingCapability({ id: "numeric-off", capabilities: { toolCalling: 0 } }), false);
	});

	it("defaults unknown models to no tool calling", () => {
		assert.equal(resolveToolCallingCapability({ id: "future-chat-model" }), false);
	});

	it("uses verified fallbacks only when metadata is silent", () => {
		assert.equal(
			resolveToolCallingCapability(
				{ id: "deepseek-v4-pro" },
				{ verifiedPatterns: VERIFIED_TOOL_CALLING_MODEL_PATTERNS }
			),
			true
		);
		assert.equal(
			resolveToolCallingCapability(
				{ id: "deepseek-v4-pro", capabilities: { toolCalling: false } },
				{ verifiedPatterns: VERIFIED_TOOL_CALLING_MODEL_PATTERNS }
			),
			false
		);
	});

	it("reports whether metadata came from the API, extension, or user", () => {
		assert.deepEqual(resolveToolCallingCapabilityDecision({ id: "api-model", capabilities: { toolCalling: true } }), {
			enabled: true,
			source: "api",
		});
		assert.deepEqual(
			resolveToolCallingCapabilityDecision(
				{
					id: "catalog-model",
					toolCallingMetadataSource: "extension",
					capabilities: { toolCalling: true },
				},
				{}
			),
			{ enabled: true, source: "extension" }
		);
		assert.deepEqual(
			resolveToolCallingCapabilityDecision(
				{ id: "future-model" },
				{ enablePatterns: ["future-*"], disablePatterns: ["future-model"] }
			),
			{ enabled: false, source: "user-disabled" }
		);
	});

	it("includes exact models that passed the GenStudio agent compatibility probes", () => {
		const config = { verifiedPatterns: VERIFIED_TOOL_CALLING_MODEL_PATTERNS };
		for (const modelId of [
			"deepseek-v3",
			"glm-4.5-air",
			"gpt-oss-120b",
			"gpt-5.4",
			"claude-haiku-4-5-20251001",
			"gemini-3.1-flash-lite-preview",
			"minimax-m2.7",
			"minimax-m3",
		]) {
			assert.equal(resolveToolCallingCapability({ id: modelId }, config), true, modelId);
		}
	});

	it("limits newly verified tool support to exact models and respects catalog exclusions", () => {
		const config = { verifiedPatterns: VERIFIED_TOOL_CALLING_MODEL_PATTERNS };
		for (const id of ["kimi-k3.1-pro", "deepseek-v4.1-flash-1214", "glm-5.3", "glm-5.4"]) {
			assert.equal(resolveToolCallingCapability({ id }, config), true);
			assert.equal(resolveToolCallingCapability({ id: id + "-test" }, config), false);
			assert.equal(resolveToolCallingCapability({ id, capabilities: { toolCalling: false } }, config), false);
		}
	});

	it("applies the Claude family Agent policy without overriding stronger signals", () => {
		const config = { verifiedPatterns: DEFAULT_TOOL_CALLING_MODEL_PATTERNS };

		assert.equal(resolveToolCallingCapability({ id: "claude-opus-4-8" }, config), true);
		assert.equal(resolveToolCallingCapability({ id: "CLAUDE-FUTURE" }, config), true);
		assert.equal(
			resolveToolCallingCapability({ id: "claude-opus-4-8", capabilities: { toolCalling: false } }, config),
			false
		);
		assert.equal(
			resolveToolCallingCapability({ id: "claude-opus-4-8" }, { ...config, disablePatterns: ["claude-opus-4-8"] }),
			false
		);
	});

	it("uses the exact verified Kimi K3 fallback without overriding stronger signals", () => {
		const config = { verifiedPatterns: VERIFIED_TOOL_CALLING_MODEL_PATTERNS };

		assert.equal(resolveToolCallingCapability({ id: "kimi-k3" }, config), true);
		assert.equal(resolveToolCallingCapability({ id: "kimi-k3-preview" }, config), false);
		assert.equal(resolveToolCallingCapability({ id: "kimi-k3", capabilities: { toolCalling: false } }, config), false);
		assert.equal(
			resolveToolCallingCapability(
				{ id: "kimi-k3", capabilities: { toolCalling: true } },
				{ ...config, disablePatterns: ["kimi-k3"] }
			),
			false
		);
	});

	it("supports explicit user enable and disable patterns with disable winning", () => {
		assert.equal(
			resolveToolCallingCapability(
				{ id: "future-chat-model", capabilities: { toolCalling: false } },
				{ enablePatterns: ["future-*"] }
			),
			true
		);
		assert.equal(
			resolveToolCallingCapability(
				{ id: "future-chat-model", capabilities: { toolCalling: true } },
				{ enablePatterns: ["future-*"], disablePatterns: ["*-model"] }
			),
			false
		);
	});
});
