import type { ProvideLanguageModelChatResponseOptions } from "vscode";
import { PRACTICAL_MAX_OUTPUT_TOKENS } from "./tokenBudget";

import {
	resolveReasoningDialectProfile,
	type ReasoningDialectProfile,
	type ReasoningEffortControl,
	type ReasoningEffortLevel,
} from "./reasoningDialect";
import { applyReasoningRequestControls } from "./reasoningRequest";
import {
	vertexAutomaticEffort,
	vertexEffortLevels,
	vertexMaxOutputTokens,
	vertexThinkingConfig,
} from "./vertex/vertexOptions";
import type { VertexRequestBody } from "./vertex/vertexTypes";
import type { GenStudioModelInfo, ModelTransport } from "./types";

type ModelConfigurationRecord = Record<string, unknown>;
type TranslationArgument = string | number | boolean;
export type ModelConfigurationTranslate = (message: string, ...args: readonly TranslationArgument[]) => string;

export type ReasoningEffort = ReasoningEffortLevel;
export type ThinkingMode = "enabled" | "disabled";
const DEFAULT_REASONING_EFFORT_LEVELS: readonly ReasoningEffort[] = ["low", "medium", "high"];

export interface GenStudioModelConfiguration {
	readonly maxOutputTokens?: number;
	readonly reasoningEffort?: ReasoningEffort;
	readonly thinkingMode?: ThinkingMode;
}

export interface GenStudioModelConfigurationPropertySchema {
	readonly type: "string" | "number";
	readonly title: string;
	readonly description?: string;
	readonly enum?: readonly unknown[];
	readonly enumItemLabels?: readonly string[];
	readonly enumDescriptions?: readonly string[];
	readonly default?: unknown;
	readonly group?: string;
	readonly minimum?: number;
	readonly maximum?: number;
}

export interface GenStudioModelConfigurationSchema {
	readonly properties: Record<string, GenStudioModelConfigurationPropertySchema>;
}

export interface ApplyOpenAIModelConfigurationOptions {
	readonly useDefaultReasoningEffort?: boolean;
}

export interface GenStudioModelConfigurationConstraints {
	readonly maxOutputTokens?: number;
}

function defaultTranslate(message: string, ...args: readonly TranslationArgument[]): string {
	return message.replace(/\{(\d+)\}/g, (match, index: string) => {
		const value = args[Number(index)];
		return value === undefined ? match : String(value);
	});
}

function getConfigurableControlLabels(schema: GenStudioModelConfigurationSchema): string[] {
	return Object.values(schema.properties)
		.filter((property) => Array.isArray(property.enum) && property.enum.length >= 2)
		.map((property) => property.title ?? property.description)
		.filter((label): label is string => typeof label === "string" && label.length > 0);
}

function isRecord(value: unknown): value is ModelConfigurationRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
	return value === "minimal" ||
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max"
		? value
		: undefined;
}

function normalizeThinkingMode(value: unknown): ThinkingMode | undefined {
	return value === "enabled" || value === "disabled" ? value : undefined;
}

function normalizeMaxOutputTokens(value: unknown, maximum?: number): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return undefined;
	}
	const normalized = Math.floor(value);
	if (normalized <= 0) {
		return undefined;
	}
	if (maximum !== undefined) {
		const normalizedMaximum = Math.floor(maximum);
		if (!Number.isFinite(normalizedMaximum) || normalizedMaximum <= 0 || normalized > normalizedMaximum) {
			return undefined;
		}
	}
	return normalized;
}

function uniqueNumbers(values: readonly number[]): number[] {
	return [...new Set(values)];
}

function formatTokenLabel(value: number): string {
	if (value >= 1024 && value % 1024 === 0) {
		return `${value / 1024}K`;
	}
	return value.toLocaleString("en-US");
}

function getMaxOutputTokenChoices(maxOutputTokens: number, firstChoice: number, additional: number[]): number[] {
	const bounded = Math.max(1, Math.floor(maxOutputTokens));
	return uniqueNumbers(
		[0, firstChoice, 4096, 8192, 16384, ...additional, bounded].filter((value) => value === 0 || value <= bounded)
	);
}

function getReasoningEffortParameterName(control: ReasoningEffortControl): string {
	if (control === "vertex-thinking-level") return "generationConfig.thinkingConfig.thinkingLevel";
	return control === "anthropic-output-config-effort" ? "output_config.effort" : "reasoning_effort";
}

function getReasoningEffortDescription(
	profile: ReasoningDialectProfile,
	translate: ModelConfigurationTranslate
): string {
	if (profile.transport === "vertex") return getAutomaticReasoningEffortDescription(profile, translate);
	if (profile.transport === "responses")
		return translate("Responses uses reasoning.effort. Automatic lets the service choose.");
	const parameterName = getReasoningEffortParameterName(profile.reasoningEffortControl);
	const selectedDescription =
		profile.reasoningEffortControl === "anthropic-output-config-effort"
			? translate("Selected values send output_config.effort on Anthropic Messages routes.")
			: translate("Selected values send reasoning_effort on OpenAI-compatible routes.");
	const automaticDescription = profile.defaultReasoningEffort
		? translate(
				"Automatic may send {0}={1} when thinking is explicitly enabled or replay safety requires the profile default.",
				parameterName,
				profile.defaultReasoningEffort
			)
		: translate("Automatic does not send {0}.", parameterName);
	const disabledDescription = profile.canDisableThinking
		? ` ${translate("Reasoning effort is ignored while thinking is disabled.")}`
		: "";
	return `${selectedDescription} ${automaticDescription}${disabledDescription}`;
}

function getAutomaticReasoningEffortDescription(
	profile: ReasoningDialectProfile,
	translate: ModelConfigurationTranslate
): string {
	if (profile.transport === "vertex") {
		return profile.defaultReasoningEffort
			? translate(
					"Automatic sends thinkingLevel={0} for this Gemini model.",
					profile.defaultReasoningEffort.toUpperCase()
				)
			: translate("Gemini uses thinkingLevel. Automatic lets the service choose.");
	}
	if (profile.transport === "responses")
		return translate("Responses uses reasoning.effort. Automatic lets the service choose.");
	const parameterName = getReasoningEffortParameterName(profile.reasoningEffortControl);
	if (profile.defaultReasoningEffort) {
		return translate(
			"Use automatic profile behavior; explicitly enabled or replay-safe thinking may send {0}={1}.",
			parameterName,
			profile.defaultReasoningEffort
		);
	}
	return translate("Do not send {0}.", parameterName);
}

function getThinkingAutomaticDescription(
	profile: ReasoningDialectProfile,
	translate: ModelConfigurationTranslate
): string {
	if (profile.defaultRequestThinkingMode === "disabled") {
		return translate(
			"Use the profile safety default, which disables thinking unless Enabled is explicitly selected and supported."
		);
	}
	return translate(
		"Use automatic provider and profile behavior, including any required safety or replay-preservation controls."
	);
}

function getThinkingEnabledDescription(
	profile: ReasoningDialectProfile,
	translate: ModelConfigurationTranslate
): string {
	if (profile.id === "glm-5.2-openai") {
		return translate(
			"Enable current-turn thinking. GLM-5.2 may still adaptively return a tool call without reasoning_content; that is a valid response, not evidence that thinking was disabled."
		);
	}
	return translate("Send the enable-thinking control supported by this model profile.");
}

function getReasoningEffortLevels(profile: ReasoningDialectProfile): readonly ReasoningEffort[] {
	return profile.reasoningEffortLevels && profile.reasoningEffortLevels.length > 0
		? profile.reasoningEffortLevels
		: DEFAULT_REASONING_EFFORT_LEVELS;
}

function isSupportedReasoningEffort(profile: ReasoningDialectProfile, effort: ReasoningEffort): boolean {
	return getReasoningEffortLevels(profile).includes(effort);
}

function formatReasoningEffortLabel(effort: ReasoningEffort): string {
	return effort.charAt(0).toUpperCase() + effort.slice(1);
}

function getReasoningEffortEnumDescriptions(
	profile: ReasoningDialectProfile,
	levels: readonly ReasoningEffort[],
	translate: ModelConfigurationTranslate
): string[] {
	const parameterName =
		profile.transport === "responses"
			? "reasoning.effort"
			: getReasoningEffortParameterName(profile.reasoningEffortControl);
	const selectedSuffix = profile.canDisableThinking
		? translate("This setting is ignored while thinking is disabled.")
		: "";
	return [
		getAutomaticReasoningEffortDescription(profile, translate),
		...levels.map(
			(level) =>
				`${translate("Send {0}={1}.", parameterName, profile.transport === "vertex" ? level.toUpperCase() : level)}${selectedSuffix ? ` ${selectedSuffix}` : ""}`
		),
	];
}

function readRawModelConfiguration(options: ProvideLanguageModelChatResponseOptions): ModelConfigurationRecord {
	const hiddenOptions = options as ProvideLanguageModelChatResponseOptions & {
		readonly configuration?: unknown;
		readonly modelConfiguration?: unknown;
	};
	const configuration = isRecord(hiddenOptions.configuration) ? hiddenOptions.configuration : {};
	const modelConfiguration = isRecord(hiddenOptions.modelConfiguration) ? hiddenOptions.modelConfiguration : {};
	return {
		...configuration,
		...modelConfiguration,
	};
}

export function resolveGenStudioModelConfiguration(
	options: ProvideLanguageModelChatResponseOptions,
	constraints: GenStudioModelConfigurationConstraints = {}
): GenStudioModelConfiguration {
	const raw = readRawModelConfiguration(options);
	const resolved: GenStudioModelConfiguration = {
		maxOutputTokens: normalizeMaxOutputTokens(raw.maxOutputTokens, constraints.maxOutputTokens),
		reasoningEffort: normalizeReasoningEffort(raw.reasoningEffort),
		thinkingMode: normalizeThinkingMode(raw.thinkingMode),
	};
	return Object.fromEntries(Object.entries(resolved).filter(([, value]) => value !== undefined));
}

export function buildGenStudioModelConfigurationSchema(
	model: GenStudioModelInfo,
	maxOutputTokens: number,
	transport: ModelTransport = "openai",
	translate: ModelConfigurationTranslate = defaultTranslate,
	profile: ReasoningDialectProfile = resolveReasoningDialectProfile({ modelId: model.id, transport })
): GenStudioModelConfigurationSchema {
	const maximum =
		transport === "vertex" ? (vertexMaxOutputTokens(model.id, maxOutputTokens) ?? maxOutputTokens) : maxOutputTokens;
	// A 1K output cap leaves no headroom for the answer with a 1K thinking budget.
	const budgeted =
		profile.currentTurnControl.kind === "anthropic-thinking" &&
		profile.currentTurnControl.enableMode !== "adaptive" &&
		profile.defaultRequestThinkingMode === "enabled";
	const expanded = model.id === "qwen4-max" && transport === "openai" && maximum > PRACTICAL_MAX_OUTPUT_TOKENS;
	const outputChoices = getMaxOutputTokenChoices(
		maximum,
		budgeted ? 2048 : 1024,
		expanded ? [32768, 65536, 131072] : []
	);
	const defaultOutputLabel = transport === "openai" ? translate("Automatic") : translate("Model default");
	const outputLabels = outputChoices.map((value) => (value === 0 ? defaultOutputLabel : formatTokenLabel(value)));
	const properties: Record<string, GenStudioModelConfigurationPropertySchema> = {
		maxOutputTokens: {
			type: "number",
			title: translate("Max output tokens"),
			description: expanded
				? translate(
						"Automatic allows up to 65,536 tokens in Copilot chat. Longer replies require enough context space."
					)
				: translate("Caps the number of tokens the model may produce for a response."),
			enum: outputChoices,
			enumItemLabels: outputLabels,
			default: 0,
			minimum: 0,
			maximum: Math.max(1, Math.floor(maximum)),
		},
	};
	if (profile.reasoningEffortControl !== "none") {
		const effortLevels = getReasoningEffortLevels(profile);
		properties.reasoningEffort = {
			type: "string",
			title: translate("Reasoning effort"),
			description: getReasoningEffortDescription(profile, translate),
			enum: ["unset", ...effortLevels],
			enumItemLabels: [
				translate("Automatic"),
				...effortLevels.map((effort) => translate(formatReasoningEffortLabel(effort))),
			],
			enumDescriptions: getReasoningEffortEnumDescriptions(profile, effortLevels, translate),
			default: "unset",
			group: "navigation",
		};
	}

	const thinkingModes: string[] = ["unset"];
	const thinkingLabels: string[] = [translate("Automatic")];
	const thinkingDescriptions: string[] = [getThinkingAutomaticDescription(profile, translate)];
	if (profile.canDisableThinking) {
		thinkingModes.push("disabled");
		thinkingLabels.push(translate("Disabled"));
		thinkingDescriptions.push(translate("Send the disable-thinking control supported by this model profile."));
	}
	if (profile.canEnableThinking) {
		thinkingModes.push("enabled");
		thinkingLabels.push(translate("Enabled"));
		thinkingDescriptions.push(getThinkingEnabledDescription(profile, translate));
	}
	if (thinkingModes.length > 1) {
		properties.thinkingMode = {
			type: "string",
			title: translate("Thinking mode"),
			description: translate("Controls thinking only for model profiles with a confirmed request parameter."),
			enum: thinkingModes,
			enumItemLabels: thinkingLabels,
			enumDescriptions: thinkingDescriptions,
			default: "unset",
		};
	}

	return { properties };
}

export function appendModelConfigurationSummaryToTooltip(
	tooltip: string,
	schema: GenStudioModelConfigurationSchema,
	translate: ModelConfigurationTranslate = defaultTranslate
): string {
	const labels = getConfigurableControlLabels(schema);
	if (labels.length === 0) {
		return tooltip;
	}
	const summary = translate("Configurable in Manage Models: {0}", labels.join(", "));
	if (tooltip.includes(summary)) {
		return tooltip;
	}
	return tooltip ? `${tooltip}\n\n${summary}` : summary;
}

/**
 * Apply after model configuration has written the user's per-model limit.
 * The BYOK bridge maps Copilot's max_output_tokens to modelOptions.max_tokens.
 * A cached selection may predate discovery, so respect both its advertised
 * reserve and the current policy budget, even when Runtime sends no limit.
 */
export function applyChatCompletionsOutputBudget(
	body: Record<string, unknown>,
	options: Pick<ProvideLanguageModelChatResponseOptions, "modelOptions">,
	advertisedOutputTokens: number,
	policyOutputTokens: number,
	dynamic?: { context: number; maximum: number },
	requestCeiling?: number
): void {
	const completionLimit = normalizeMaxOutputTokens(body.max_completion_tokens);
	// Copilot echoes the advertised reserve. Replace just that hint for an
	// eligible request. The picker cap already in the body is independent.
	const host = options.modelOptions;
	let reserve = Math.min(advertisedOutputTokens, policyOutputTokens);
	let hostLimit = host?.max_tokens;
	if (
		dynamic &&
		host?._enableThinking === true &&
		hostLimit === PRACTICAL_MAX_OUTPUT_TOKENS &&
		advertisedOutputTokens === hostLimit &&
		policyOutputTokens === hostLimit &&
		host?.max_completion_tokens === undefined &&
		completionLimit === undefined &&
		Array.isArray(body.messages) &&
		body.messages.length > 0 &&
		body.messages.every((m) => typeof m?.content === "string" || (m?.content == null && Array.isArray(m?.tool_calls)))
	) {
		// Use the assembled request including replayed reasoning and tool
		// schemas. Count each UTF-8 byte as a token and allow extra space for
		// server framing. This estimate can only grant extra space, never
		// shrink the normal host reserve for a long conversation.
		const remaining = dynamic.context - Buffer.byteLength(JSON.stringify(body), "utf8") - 16384;
		const target = normalizeMaxOutputTokens(body.max_tokens) ?? 65536;
		reserve = Math.max(reserve, Math.min(target, dynamic.maximum, remaining));
		hostLimit = reserve;
	}
	const limits = [
		reserve,
		hostLimit,
		options.modelOptions?.max_completion_tokens,
		body.max_tokens,
		completionLimit,
		requestCeiling,
	]
		.map((value) => normalizeMaxOutputTokens(value))
		.filter((limit) => limit !== undefined);

	// Preserve the request dialect and never send both names.
	delete body.max_tokens;
	delete body.max_completion_tokens;
	if (limits.length) {
		body[completionLimit === undefined ? "max_tokens" : "max_completion_tokens"] = Math.min(...limits);
	}
}

export function applyOpenAIModelConfiguration(
	body: Record<string, unknown>,
	configuration: GenStudioModelConfiguration,
	profile?: ReasoningDialectProfile,
	options: ApplyOpenAIModelConfigurationOptions = {}
): void {
	if (configuration.maxOutputTokens !== undefined) {
		body.max_tokens = configuration.maxOutputTokens;
	}
	const resolvedProfile =
		profile ??
		resolveReasoningDialectProfile({
			modelId: typeof body.model === "string" ? body.model : "",
			transport: "openai",
		});
	const thinkingIsDisabled = configuration.thinkingMode === "disabled" && resolvedProfile.canDisableThinking;
	const shouldSendEffort = resolvedProfile.reasoningEffortControl === "openai-reasoning-effort" && !thinkingIsDisabled;
	const configuredEffort =
		configuration.reasoningEffort && isSupportedReasoningEffort(resolvedProfile, configuration.reasoningEffort)
			? configuration.reasoningEffort
			: undefined;
	const defaultEffort =
		resolvedProfile.defaultReasoningEffort &&
		isSupportedReasoningEffort(resolvedProfile, resolvedProfile.defaultReasoningEffort)
			? resolvedProfile.defaultReasoningEffort
			: undefined;
	const reasoningEffort =
		configuredEffort ??
		(configuration.thinkingMode === "enabled" || options.useDefaultReasoningEffort ? defaultEffort : undefined);
	if (shouldSendEffort && reasoningEffort !== undefined) {
		body.reasoning_effort = reasoningEffort;
	}
	applyReasoningRequestControls(body, resolvedProfile, configuration);
}

export function applyAnthropicModelConfiguration(
	body: Record<string, unknown>,
	configuration: GenStudioModelConfiguration,
	modelOrProfile?: string | ReasoningDialectProfile
): void {
	if (configuration.maxOutputTokens !== undefined) {
		body.max_tokens = configuration.maxOutputTokens;
	}
	const resolvedProfile =
		typeof modelOrProfile === "object" && modelOrProfile !== null
			? modelOrProfile
			: resolveReasoningDialectProfile({
					modelId: modelOrProfile ?? (typeof body.model === "string" ? body.model : ""),
					transport: "anthropic",
				});
	if (
		resolvedProfile.reasoningEffortControl === "anthropic-output-config-effort" &&
		configuration.thinkingMode !== "disabled" &&
		configuration.reasoningEffort !== undefined &&
		isSupportedReasoningEffort(resolvedProfile, configuration.reasoningEffort)
	) {
		const existing = isRecord(body.output_config) ? body.output_config : {};
		body.output_config = {
			...existing,
			effort: configuration.reasoningEffort,
		};
	}
	if (configuration.thinkingMode === "disabled") {
		delete body.output_config;
	}
}

export function applyVertexModelConfiguration(
	body: Pick<VertexRequestBody, "generationConfig">,
	configuration: GenStudioModelConfiguration,
	modelId?: string
): void {
	const thinkingConfig = modelId
		? vertexThinkingConfig(configuration, vertexEffortLevels(modelId), vertexAutomaticEffort(modelId))
		: undefined;
	// An explicit picker value limits the request to one stream. Otherwise
	// retain the policy budget, which may include opted-in continuation hops.
	const selected = configuration.maxOutputTokens;
	const maxOutputTokens = modelId && selected !== undefined ? vertexMaxOutputTokens(modelId, selected) : selected;
	if (configuration.maxOutputTokens === undefined && !thinkingConfig) return;
	body.generationConfig = {
		...body.generationConfig,
		...(maxOutputTokens !== undefined && { maxOutputTokens }),
		...(thinkingConfig && { thinkingConfig }),
	};
}
