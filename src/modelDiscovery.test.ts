import assert from "assert/strict";

import {
	chooseSupportedTransport,
	classifyGenStudioModelType,
	formatGenStudioModelType,
	normalizeGenStudioModelsResponse,
	resolveGenStudioModelVersion,
	selectGenStudioChatModels,
} from "./modelDiscovery";
import type { GenStudioModelInfo } from "./types";

function modelRow(id: string, modelType: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		object: "model",
		created: 0,
		owned_by: "",
		max_output_length: 131072,
		context_length: 262144,
		model_type: modelType,
		...overrides,
	};
}

describe("GenStudio model discovery", () => {
	it("validates and normalizes the live list response", () => {
		const normalized = normalizeGenStudioModelsResponse({
			object: "list",
			data: [
				modelRow(" model-a ", "大语言模型", {
					created: -1,
					owned_by: " GenStudio ",
					max_output_length: 131072.9,
					context_length: 262144.9,
				}),
				modelRow("model-b", "多模态模型", {
					max_output_length: 0,
					context_length: 0,
				}),
				modelRow("model-a", "大语言模型"),
				modelRow("", "大语言模型"),
				modelRow("not-a-model", "大语言模型", { object: "other" }),
			],
		});

		assert.equal(normalized.ok, true);
		if (!normalized.ok) {
			return;
		}
		assert.equal(normalized.value.rawModelCount, 5);
		assert.equal(normalized.value.models.length, 2);
		assert.equal(normalized.value.duplicateModelCount, 1);
		assert.equal(normalized.value.malformedModelCount, 2);

		const [first, second] = normalized.value.models;
		assert.equal(first.id, "model-a");
		assert.equal(first.created, 0);
		assert.equal(first.owned_by, "GenStudio");
		assert.equal(first.context_length, 262144);
		assert.equal(first.max_output_length, 131072);
		assert.equal(first.max_tokens, 131072);
		assert.equal(first.maxOutputTokens, 131072);

		assert.equal(second.context_length, undefined);
		assert.equal(second.max_output_length, undefined);
		assert.equal(second.max_tokens, undefined);
		assert.equal(second.maxOutputTokens, undefined);
	});

	it("accepts the validated legacy nested list envelope", () => {
		const normalized = normalizeGenStudioModelsResponse({
			code: 0,
			data: {
				object: "list",
				data: [modelRow("model-a", "大语言模型")],
			},
		});

		assert.equal(normalized.ok, true);
		if (normalized.ok) {
			assert.deepEqual(
				normalized.value.models.map((model) => model.id),
				["model-a"]
			);
		}
	});

	it("normalizes explicit image-input capability flags", () => {
		const normalized = normalizeGenStudioModelsResponse({
			object: "list",
			data: [
				modelRow("vision-on", "多模态模型", { supports_image_in: true }),
				modelRow("vision-off", "多模态模型", { supports_image_in: false }),
				modelRow("vision-invalid", "多模态模型", { supports_image_in: "true" }),
			],
		});

		assert.equal(normalized.ok, true);
		if (normalized.ok) {
			assert.deepEqual(
				normalized.value.models.map((model) => model.supports_image_in),
				[true, false, undefined]
			);
		}
	});

	it("rejects envelopes that do not identify a GenStudio model list", () => {
		const normalized = normalizeGenStudioModelsResponse({
			data: [modelRow("model-a", "大语言模型")],
		});

		assert.deepEqual(normalized, {
			ok: false,
			error: 'Unexpected models response structure: expected object "list" with a data array',
		});
	});

	it("selects only known chat categories and reports filtered categories", () => {
		const models = [
			modelRow("llm", "大语言模型"),
			modelRow("multimodal", "多模态模型"),
			modelRow("image", "生图大模型"),
			modelRow("video", "视频大模型"),
			modelRow("embedding", "向量模型"),
			modelRow("reranker", "重排序模型"),
			modelRow("future", "未来模型"),
			modelRow("decision", "决策模型"),
		] as unknown as GenStudioModelInfo[];

		const selected = selectGenStudioChatModels(models);

		assert.deepEqual(
			selected.models.map((model) => model.id),
			["llm", "multimodal"]
		);
		assert.equal(selected.nonChatModelCount, 5);
		assert.equal(selected.unknownModelTypeCount, 1);
		assert.equal(selected.liveOutputLimitCount, 2);
	});

	it("classifies and labels model types without inferring input modality", () => {
		assert.equal(classifyGenStudioModelType("大语言模型"), "chat");
		assert.equal(classifyGenStudioModelType("多模态模型"), "chat");
		assert.equal(classifyGenStudioModelType("生图大模型"), "non-chat");
		assert.equal(classifyGenStudioModelType(undefined), "unknown");
		assert.equal(formatGenStudioModelType("多模态模型"), "Multimodal model");
		assert.equal(formatGenStudioModelType("未来模型"), "未来模型");
	});

	it("normalizes protocol declarations and refuses destinations or forged evidence", () => {
		const snapshot = normalizeGenStudioModelsResponse({
			object: "list",
			data: [
				modelRow("m", "大语言模型", {
					supported_protocols: ["messages", "responses", "messages", "alien", "constructor"],
					protocol_capabilities: {
						messages: {
							tool_calling: false,
							image_input: true,
							reasoning: false,
							baseUrl: "https://untrusted.invalid",
						},
						responses: { tool_calling: true, image_input: "true" },
						"chat-completions": { tool_calling: "false" },
						"generate-content": { reasoning: true },
						alien: { tool_calling: true },
					},
					baseUrl: "https://untrusted.invalid",
					headers: { Authorization: "untrusted" },
					supportedTransports: ["openai"],
					protocolCapabilities: { responses: { imageInput: true } },
					toolCallingMetadataSource: "extension",
				}),
			],
		});
		assert(snapshot.ok);
		const row = snapshot.value.models[0];
		assert.deepEqual(row.supportedTransports, ["anthropic", "responses"]);
		assert.deepEqual(row.protocolCapabilities, {
			anthropic: { toolCalling: false, imageInput: true, reasoning: false },
			responses: { toolCalling: true },
			vertex: { reasoning: true },
		});
		assert.equal(chooseSupportedTransport(row, "openai"), "responses");
		assert.equal(chooseSupportedTransport(row, "responses"), "responses");
		assert.equal(row.baseUrl, undefined);
		assert.equal("headers" in row, false);
		assert.equal(row.toolCallingMetadataSource, undefined);
	});

	it("selects a deterministic protocol independent of service order, preferring tool evidence", () => {
		const m: GenStudioModelInfo = { id: "sample", object: "model", owned_by: "", created: 0 };
		for (const available of [
			["anthropic", "responses", "openai"],
			["responses", "openai", "anthropic"],
		] as const) {
			const row = { ...m, supportedTransports: [...available] };
			assert.equal(chooseSupportedTransport(row, "vertex"), "openai");
			assert.equal(
				chooseSupportedTransport({ ...row, protocolCapabilities: { openai: { toolCalling: false } } }, "vertex"),
				"anthropic"
			);
			assert.equal(
				chooseSupportedTransport({ ...row, protocolCapabilities: { responses: { toolCalling: true } } }, "vertex"),
				"responses"
			);
			assert.equal(
				chooseSupportedTransport({ ...row, protocolCapabilities: { responses: { toolCalling: true } } }, "anthropic"),
				"anthropic"
			);
		}
	});

	it("does not interpret absent, malformed or unknown declarations as negative capability evidence", () => {
		for (const value of [undefined, "responses", [], ["future"], true, null]) {
			const result = normalizeGenStudioModelsResponse({
				object: "list",
				data: [modelRow("model", "大语言模型", { supported_protocols: value, protocol_capabilities: value })],
			});
			assert(result.ok);
			const row = result.value.models[0];
			assert.equal(row.supportedTransports, undefined);
			assert.equal(row.protocolCapabilities, undefined);
			assert.equal(chooseSupportedTransport(row, "responses"), "responses");
		}
	});

	it("does not expose placeholder creation values as model versions", () => {
		assert.equal(resolveGenStudioModelVersion({ created: 0 }), "1.0.0");
		assert.equal(resolveGenStudioModelVersion({ created: 1720000000 }), "1720000000");
		assert.equal(resolveGenStudioModelVersion({ created: 0, version: " current " }), "current");
	});
});
