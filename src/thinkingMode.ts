/**
 * Conservative guard for request paths that cannot safely replay tool history.
 * A verified profile with its own replay preflight can override this fallback.
 * Explicit user and workspace overrides continue to apply.
 */
export const DEFAULT_DISABLE_THINKING_PATTERNS: readonly string[] = [
	"mimo-v2-pro",
	"mimo-v2.5-pro",
	"mimo-v2.5",
	"mimo-v2-omni",
	"mimo-v2-flash",
	"deepseek-v4*",
];

/**
 * Built-in replay-capable model IDs and families. These profiles have
 * provider-native replay adapters and preflight, including whole-history replay
 * for preserved-thinking Kimi models.
 */
export const DEFAULT_ENABLE_THINKING_ROUND_TRIP_PATTERNS: readonly string[] = [
	"mimo-v2*",
	"deepseek-v4-pro",
	"deepseek-v4-flash",
	"deepseek-v4.1-flash-1214",
	"deepseek-r1",
	"deepseek-v3.2-thinking",
	"glm-5*",
	"glm-4.7*",
	"kimi-k2-thinking",
	"kimi-k2.5",
	"kimi-k2.6",
	"kimi-k2.7-code",
	"kimi-k2.7-code-highspeed",
	"kimi-k3",
	"kimi-k3.1-pro",
	"minimax*",
];

export type ThinkingReplayStoreMode = "localEncrypted" | "memory";

export const DEFAULT_THINKING_REPLAY_STORE_MODE: ThinkingReplayStoreMode = "localEncrypted";

type GenStudioConfiguration = Pick<import("vscode").WorkspaceConfiguration, "get" | "inspect">;

function getGenStudioConfiguration(): GenStudioConfiguration {
	// Delay the `vscode` require so pure unit tests for pattern matching can run
	// under Node without the VS Code extension host module.
	const vscode = require("vscode") as typeof import("vscode");
	return vscode.workspace.getConfiguration("infiniai");
}

function uniquePatterns(patterns: readonly string[]): string[] {
	return [...new Set(patterns)];
}

function asPatternList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function escapeRegexLiteral(input: string): string {
	return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesPattern(modelId: string, pattern: string): boolean {
	if (!pattern) {
		return false;
	}
	const id = modelId.toLowerCase();
	const pat = pattern.toLowerCase();
	if (pat === id) {
		return true;
	}
	if (!pat.includes("*")) {
		return false;
	}
	const segments = pat.split("*").map(escapeRegexLiteral);
	return new RegExp(`^${segments.join(".*")}$`).test(id);
}

/**
 * Returns true when `modelId` matches any of `patterns`.
 */
export function shouldDisableThinking(modelId: string, patterns: readonly string[]): boolean {
	if (!modelId) {
		return false;
	}
	for (const p of patterns) {
		if (matchesPattern(modelId, p)) {
			return true;
		}
	}
	return false;
}

/** A user or workspace override takes precedence even when replay is available.
 * get() alone also returns the manifest safety defaults, which a verified replay
 * path may override. inspect() distinguishes those from an explicit pattern. */
export function isThinkingExplicitlyDisabled(
	modelId: string,
	cfg: GenStudioConfiguration = getGenStudioConfiguration()
): boolean {
	const setting = "disableThinkingForModels";
	const values = cfg.inspect?.<unknown>(setting);
	const patterns = values
		? (values.workspaceFolderValue ?? values.workspaceValue ?? values.globalValue)
		: cfg.get<unknown>(setting, []);
	return shouldDisableThinking(modelId, asPatternList(patterns));
}

/**
 * Read the effective disable-thinking pattern list from VS Code settings. User
 * patterns are additions to the built-in safety defaults, not replacements.
 */
export function getEffectiveDisableThinkingPatterns(cfg: GenStudioConfiguration = getGenStudioConfiguration()): string[] {
	const user = asPatternList(cfg.get<unknown>("disableThinkingForModels", []));
	return uniquePatterns([...DEFAULT_DISABLE_THINKING_PATTERNS, ...user]);
}

/**
 * Backward-compatible name for callers that already consume the effective list.
 */
export function getDisableThinkingPatterns(): string[] {
	return getEffectiveDisableThinkingPatterns();
}

/**
 * Read the effective thinking round-trip list. User patterns extend the
 * built-in replay-capable family defaults.
 */
export function getThinkingRoundTripPatterns(cfg: GenStudioConfiguration = getGenStudioConfiguration()): string[] {
	const user = asPatternList(cfg.get<unknown>("enableThinkingRoundTripForModels", []));
	return uniquePatterns([...DEFAULT_ENABLE_THINKING_ROUND_TRIP_PATTERNS, ...user]);
}

/**
 * Returns true when `modelId` matches the explicit round-trip opt-in list.
 */
export function shouldEnableThinkingRoundTrip(modelId: string, patterns: readonly string[]): boolean {
	return shouldDisableThinking(modelId, patterns);
}

/** Existing localPlaintext preferences upgrade to encrypted storage. */
export function getThinkingReplayStoreMode(): ThinkingReplayStoreMode {
	const cfg = getGenStudioConfiguration();
	const configured = cfg.get<unknown>("thinkingReplayStore", DEFAULT_THINKING_REPLAY_STORE_MODE);
	return configured === "memory" ? "memory" : DEFAULT_THINKING_REPLAY_STORE_MODE;
}

/**
 * Conservative predicate for whether this request path can preserve and replay
 * `reasoning_content` end to end. Constructor availability alone is not enough.
 */
export function isKnownThinkingRoundTripSafeRequest(): boolean {
	return false;
}

/**
 * Mutate an OpenAI-compatible request body to explicitly disable thinking
 * mode. Sets both vendor flavors (`enable_thinking` and `thinking.type`)
 * so the request works regardless of which family the upstream service
 * recognizes; unknown fields are ignored by both MiMo and DeepSeek.
 */
export function applyDisableThinking(rb: Record<string, unknown>): void {
	rb.enable_thinking = false;
	rb.thinking = { type: "disabled" };
}
