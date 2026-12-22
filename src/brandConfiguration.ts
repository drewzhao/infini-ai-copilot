import type { ConfigurationTarget, WorkspaceConfiguration } from "vscode";

// These settings are not language-specific. Replay storage is application-only.
const scopes = ["defaultValue", "globalValue", "workspaceValue", "workspaceFolderValue"] as const;

// ConfigurationTarget is a runtime enum. Keep this module usable outside the
// extension host, including when importing pure thinking-policy helpers.
const targetScopes = {
	1: "globalValue",
	2: "workspaceValue",
	3: "workspaceFolderValue",
} as const satisfies Record<ConfigurationTarget, (typeof scopes)[number]>;

/** Preserve VS Code's object merging for retry. All arrays replace earlier values. */
function mergeValue<T>(previous: T | undefined, value: T | undefined): T | undefined {
	if (value === undefined) {
		return previous;
	}
	if (
		previous &&
		typeof previous === "object" &&
		!Array.isArray(previous) &&
		value &&
		typeof value === "object" &&
		!Array.isArray(value)
	) {
		return { ...previous, ...value };
	}
	return value;
}

/**
 * Resolve each setting independently. An explicit genstudio value wins at
 * the same scope, while a more specific infiniai value still takes priority
 * over a less specific one. Reading settings never migrates or rewrites them.
 */
export function getGenStudioConfiguration(
	workspace: Pick<typeof import("vscode").workspace, "getConfiguration"> = require("vscode").workspace
): WorkspaceConfiguration {
	const current = workspace.getConfiguration("genstudio");
	const legacy = workspace.getConfiguration("infiniai");

	function inspect<T>(section: string) {
		const primary = current.inspect?.<T>(section);
		// Only an explicit user opt-in may increase request or cache write costs.
		if (
			["claudePromptCacheTtl", "gemini.longDecodeMaxTokens", "gemini.signatureRetry", "gemini.toolBufferMs"].includes(
				section
			)
		) {
			const userOnly: NonNullable<typeof primary> = {
				key: "genstudio." + section,
				defaultValue: primary?.defaultValue,
				globalValue: primary?.globalValue,
			};
			return userOnly;
		}
		const fallback = legacy.inspect?.<T>(section);
		if (!primary && !fallback) {
			return undefined;
		}
		const result: NonNullable<typeof primary> = { key: `genstudio.${section}` };
		for (const scope of scopes) {
			// A checked-out project must never redirect credentials or change storage.
			if (
				[
					"thinkingReplayStore",
					"gatewayUrl",
					"baseUrl",
					"anthropic.baseUrl",
					"modelDiscoveryUrl",
					"modelRoutes",
				].includes(section) &&
				(scope === "workspaceValue" || scope === "workspaceFolderValue")
			) {
				continue;
			}
			const value = primary?.[scope] === undefined ? fallback?.[scope] : primary[scope];
			if (value !== undefined) {
				result[scope] = value;
			}
		}
		return result;
	}

	function get<T>(section: string): T | undefined;
	function get<T>(section: string, defaultValue: T): T;
	function get<T>(section: string, defaultValue?: T): T | undefined {
		const values = inspect<T>(section);
		if (!values) {
			return current.get<T>(section) ?? legacy.get<T>(section) ?? defaultValue;
		}
		let value: T | undefined;
		for (const scope of scopes) {
			value = mergeValue(value, values[scope]);
		}
		return value === undefined ? defaultValue : value;
	}

	return {
		get,
		inspect,
		has: (section) => get(section) !== undefined,
		async update(section, value, target, overrideInLanguage) {
			if (value === undefined) {
				// A reset must not resurrect a deprecated value. Clear it first,
				// only in the requested scope, so other scopes remain intact.
				const scope = typeof target === "number" ? targetScopes[target] : target ? "globalValue" : "workspaceValue";
				const old = legacy.inspect ? legacy.inspect(section)?.[scope] : legacy.get(section);
				if (old !== undefined) {
					await legacy.update(section, undefined, target, overrideInLanguage);
				}
			}
			await current.update(section, value, target, overrideInLanguage);
		},
	};
}
