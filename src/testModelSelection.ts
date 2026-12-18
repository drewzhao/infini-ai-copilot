import type { LanguageModelChatInformation } from "vscode";

import type { GenStudioModelInfo } from "./types";

export function getVisibleGenStudioTestModels(
	infos: readonly LanguageModelChatInformation[],
	models: readonly GenStudioModelInfo[],
	isHidden: (modelId: string) => boolean
): LanguageModelChatInformation[] {
	const genStudioModelIds = new Set(models.map((model) => model.id));
	return infos.filter((info) => genStudioModelIds.has(info.id) && !isHidden(info.id));
}
