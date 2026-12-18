import assert from "assert/strict";
import type { LanguageModelChatInformation } from "vscode";

import { getVisibleGenStudioTestModels } from "./testModelSelection";
import type { GenStudioModelInfo } from "./types";

function model(id: string): GenStudioModelInfo {
	return {
		id,
		object: "model",
		created: 0,
		owned_by: "infiniai",
	};
}

function info(id: string): LanguageModelChatInformation {
	return {
		id,
		name: id,
		family: id,
		version: "1",
		maxInputTokens: 1000,
		maxOutputTokens: 100,
		capabilities: {
			toolCalling: false,
			imageInput: false,
		},
	};
}

describe("getVisibleGenStudioTestModels", () => {
	it("keeps only visible models from the GenStudio discovery cache", () => {
		const result = getVisibleGenStudioTestModels(
			[info("genstudio-chat"), info("other-provider-model"), info("hidden-genstudio-chat")],
			[model("genstudio-chat"), model("hidden-genstudio-chat")],
			(modelId) => modelId === "hidden-genstudio-chat"
		);

		assert.deepEqual(
			result.map((item) => item.id),
			["genstudio-chat"]
		);
	});

	it("does not require tool-calling capability for a simple health request", () => {
		const result = getVisibleGenStudioTestModels([info("plain-chat")], [model("plain-chat")], () => false);

		assert.deepEqual(
			result.map((item) => item.id),
			["plain-chat"]
		);
	});
});
