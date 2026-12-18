import assert from "assert/strict";

import { enrichModelWithBuiltInMetadata, getBuiltInGenStudioModelMetadata, inferModelFamily } from "./catalogMetadata";
import type { GenStudioModelInfo } from "./types";

function liveModel(id: string, overrides: Partial<GenStudioModelInfo> = {}): GenStudioModelInfo {
	return {
		id,
		object: "model",
		created: 1,
		owned_by: "live",
		...overrides,
	};
}

describe("built-in GenStudio catalog metadata", () => {
	it("enriches known Claude-compatible models without overriding live fields", () => {
		const enriched = enrichModelWithBuiltInMetadata(
			liveModel("deepseek-v4-pro", {
				apiMode: "openai",
				max_tokens: 123,
				capabilities: { toolCalling: true },
			})
		);

		assert.equal(enriched.family, "deepseek-v4");
		assert.equal(enriched.apiMode, "openai");
		assert.equal(enriched.endpointKind, "messages");
		assert.equal(enriched.max_tokens, 123);
		assert.equal(enriched.context_length, 1024000);
		assert.equal(enriched.capabilities?.toolCalling, true);
		assert.match(enriched.detail ?? "", /Claude-compatible/);
	});

	it("fills picker and capability metadata for known multimodal models", () => {
		const enriched = enrichModelWithBuiltInMetadata(liveModel("kimi-k2.6"));

		assert.equal(enriched.displayName, "kimi-k2.6");
		assert.equal(enriched.family, "kimi-k2");
		assert.equal(enriched.apiMode, "anthropic");
		assert.equal(enriched.endpointKind, "messages");
		assert.equal(enriched.max_tokens, 131072);
		assert.equal(enriched.vision, true);
		assert.deepEqual(enriched.input_modalities, ["text", "image"]);
		assert.equal(enriched.capabilities?.toolCalling, true);
		assert.equal(enriched.capabilities?.imageInput, true);
	});

	it("records whether tool capability came from live API or bundled metadata", () => {
		const bundled = enrichModelWithBuiltInMetadata(liveModel("deepseek-r1"));
		const live = enrichModelWithBuiltInMetadata(liveModel("deepseek-r1", { capabilities: { toolCalling: false } }));
		const unknown = enrichModelWithBuiltInMetadata(liveModel("future-model"));

		assert.equal(bundled.toolCallingMetadataSource, "extension");
		assert.equal(live.toolCallingMetadataSource, "api");
		assert.equal(unknown.toolCallingMetadataSource, undefined);
	});

	it("keeps a positive live output ceiling authoritative over stale built-in metadata", () => {
		const enriched = enrichModelWithBuiltInMetadata(
			liveModel("kimi-k2.6", {
				context_length: 300000,
				max_output_length: 262144,
			})
		);

		assert.equal(enriched.max_output_length, 262144);
		assert.equal(enriched.max_tokens, 262144);
		assert.equal(enriched.maxOutputTokens, 262144);
		assert.match(enriched.tooltip ?? "", /Context: 300,000 tokens/);
		assert.match(enriched.tooltip ?? "", /Max output: 262,144 tokens/);
		assert.doesNotMatch(enriched.tooltip ?? "", /Max output: 131,072 tokens/);
	});

	it("replaces placeholder ownership for live-only models", () => {
		const enriched = enrichModelWithBuiltInMetadata(
			liveModel("future-model", {
				created: 0,
				owned_by: "",
			})
		);

		assert.equal(enriched.created, 0);
		assert.equal(enriched.owned_by, "GenStudio");
	});

	it("defaults GLM models to the OpenClaw Z.AI OpenAI-compatible protocol", () => {
		for (const id of ["glm-4.5", "glm-4.5-air", "glm-4.6", "glm-4.7", "glm-5", "glm-5.1", "glm-5.2"]) {
			const enriched = enrichModelWithBuiltInMetadata(liveModel(id));

			assert.equal(enriched.apiMode, "openai", id);
			assert.equal(enriched.endpointKind, "chat.completions", id);
			assert.doesNotMatch(enriched.detail ?? "", /Claude-compatible/, id);
			assert.doesNotMatch(enriched.tooltip ?? "", /Endpoint: Claude兼容/, id);
		}
	});

	it("does not turn missing tool scene tags into hard tool-calling negatives", () => {
		assert.equal(getBuiltInGenStudioModelMetadata("deepseek-v4-pro")?.capabilities?.toolCalling, undefined);
		assert.equal(getBuiltInGenStudioModelMetadata("deepseek-v4-flash")?.capabilities?.toolCalling, undefined);
		assert.equal(getBuiltInGenStudioModelMetadata("mimo-v2-pro")?.capabilities?.toolCalling, undefined);
		assert.equal(getBuiltInGenStudioModelMetadata("mimo-v2.5-pro")?.capabilities?.toolCalling, undefined);
	});

	it("uses a practical output reserve for VS Code prompt budgets", () => {
		const cases: Array<[string, number]> = [
			["glm-5.2", 1015808],
			["glm-5.1", 172032],
			["glm-5", 172032],
			["kimi-k2.6", 229376],
			["deepseek-v4-pro", 991232],
			["deepseek-v4-flash", 991232],
			["kimi-k2.5", 229376],
			["mimo-v2-pro", 258048],
			["mimo-v2.5-pro", 258048],
			["qwen3-14b", 122880],
			["deepseek-v3", 114688],
		];

		for (const [id, expectedMaxInputTokens] of cases) {
			assert.equal(getBuiltInGenStudioModelMetadata(id)?.maxInputTokens, expectedMaxInputTokens, id);
		}
	});

	it("records GLM 5.2 million-token metadata", () => {
		const metadata = getBuiltInGenStudioModelMetadata("glm-5.2");

		assert.equal(metadata?.family, "glm-5");
		assert.equal(metadata?.maxContextTokens, 1048576);
		assert.equal(metadata?.maxInputTokens, 1015808);
		assert.equal(metadata?.maxOutputTokens, 131072);
		assert.equal(metadata?.apiMode, "openai");
		assert.equal(metadata?.endpointKind, "chat.completions");
		assert.match(metadata?.tooltip ?? "", /Context: 1,048,576 tokens/);
	});

	it("uses reviewed limits only as fallbacks, never as capability declarations", () => {
		const kimi = getBuiltInGenStudioModelMetadata("kimi-k3");
		assert.equal(kimi?.maxContextTokens, 1048576);
		assert.equal(kimi?.maxOutputTokens, undefined); // context copied into output is ambiguous
		assert.equal(kimi?.capabilities, undefined);
		assert.equal(kimi?.apiMode, undefined);
		const current = enrichModelWithBuiltInMetadata(
			liveModel("glm-5.4", {
				context_length: 128000,
				max_output_length: 20000,
			})
		);
		assert.equal(current.context_length, 128000);
		assert.equal(current.maxOutputTokens, 20000);
		assert.equal(current.maxInputTokens, 108000);
		for (const id of ["__proto__", "constructor", "toString"])
			assert.equal(getBuiltInGenStudioModelMetadata(id), undefined);
	});

	it("keeps a useful family for unknown models", () => {
		assert.equal(getBuiltInGenStudioModelMetadata("unknown-model"), undefined);
		assert.equal(enrichModelWithBuiltInMetadata(liveModel("unknown-model")).family, "unknown-model");
		assert.equal(inferModelFamily("qwen3-next-80b-a3b-thinking"), "qwen3-next");
		assert.equal(inferModelFamily("kimi-k3"), "kimi-k3");
	});
});
