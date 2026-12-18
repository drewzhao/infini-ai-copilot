import assert from "assert/strict";
import type { WorkspaceConfiguration } from "vscode";
import { getGenStudioConfiguration } from "./brandConfiguration";

interface Setting {
	defaultValue?: unknown;
	globalValue?: unknown;
	workspaceValue?: unknown;
	workspaceFolderValue?: unknown;
}

function settings(entries: Record<string, Setting>, withInspect = true) {
	const writes: unknown[][] = [];
	const config = getGenStudioConfiguration({
		getConfiguration(namespace) {
			const name = (section: string) => `${namespace}.${section}`;
			return {
				has: (section: string) => Object.hasOwn(entries, name(section)),
				get(section: string) {
					const values = entries[name(section)];
					return values?.workspaceFolderValue ?? values?.workspaceValue ?? values?.globalValue ?? values?.defaultValue;
				},
				inspect: withInspect
					? (section: string) => {
							const key = name(section);
							return entries[key] && { key, ...entries[key] };
						}
					: undefined,
				async update(section: string, value: unknown, target: unknown) {
					writes.push([name(section), value, target]);
				},
			} as WorkspaceConfiguration;
		},
	});
	return { config, writes };
}

describe("GenStudio configuration compatibility", () => {
	it("keeps custom endpoints and routes when a different setting uses the new namespace", () => {
		const routes = [{ pattern: "custom-*", transport: "openai", baseUrl: "https://routes.example/v1" }];
		const { config, writes } = settings({
			"genstudio.hiddenModels": { globalValue: ["hidden"] },
			"genstudio.baseUrl": { defaultValue: "https://cloud.infini-ai.com/maas/v1" },
			"genstudio.anthropic.baseUrl": { defaultValue: "https://cloud.infini-ai.com/maas" },
			"genstudio.modelDiscoveryUrl": { defaultValue: "" },
			"genstudio.modelRoutes": { defaultValue: [] },
			"infiniai.baseUrl": { globalValue: "https://proxy.example/v1" },
			"infiniai.anthropic.baseUrl": { globalValue: "https://messages.example" },
			"infiniai.modelDiscoveryUrl": { globalValue: "https://catalog.example/models" },
			"infiniai.modelRoutes": { globalValue: routes },
		});
		assert.equal(config.get("baseUrl"), "https://proxy.example/v1");
		assert.equal(config.get("anthropic.baseUrl"), "https://messages.example");
		assert.equal(config.get("modelDiscoveryUrl"), "https://catalog.example/models");
		assert.deepEqual(config.get("modelRoutes"), routes);
		assert.deepEqual(config.get("hiddenModels"), ["hidden"]);
		assert.deepEqual(writes, []);
	});

	it("keeps memory-only replay until the user explicitly changes it", () => {
		const legacy = { "infiniai.thinkingReplayStore": { globalValue: "memory" } };
		const { config } = settings({
			...legacy,
			"genstudio.thinkingReplayStore": { defaultValue: "localEncrypted", workspaceValue: "localEncrypted" },
		});
		assert.equal(config.get("thinkingReplayStore"), "memory");
		assert.equal(config.inspect("thinkingReplayStore")?.workspaceValue, undefined);
		const changed = settings({
			...legacy,
			"genstudio.thinkingReplayStore": { defaultValue: "localEncrypted", globalValue: "localEncrypted" },
		});
		assert.equal(changed.config.get("thinkingReplayStore"), "localEncrypted");
	});

	it("resolves scope before brand and reports explicit arrays separately from defaults", () => {
		const { config } = settings({
			"genstudio.disableThinkingForModels": { defaultValue: ["builtin"], globalValue: ["user"] },
			"infiniai.disableThinkingForModels": { globalValue: ["old"], workspaceValue: [] },
			"genstudio.toolCallingModels": { workspaceValue: ["workspace"] },
			"infiniai.toolCallingModels": { workspaceFolderValue: ["folder"] },
		});
		assert.deepEqual(config.get("disableThinkingForModels"), []);
		assert.deepEqual(config.inspect("disableThinkingForModels"), {
			key: "genstudio.disableThinkingForModels",
			defaultValue: ["builtin"],
			globalValue: ["user"],
			workspaceValue: [],
		});
		assert.deepEqual(config.get("toolCallingModels"), ["folder"]);
	});

	it("honors explicit new values equal to defaults, including empty routes, strings and zero", () => {
		const { config } = settings({
			"infiniai.modelRoutes": { workspaceValue: [{ pattern: "*", baseUrl: "https://old.example" }] },
			"genstudio.modelRoutes": { defaultValue: [], workspaceValue: [] },
			"infiniai.modelDiscoveryUrl": { globalValue: "https://old.example/models" },
			"genstudio.modelDiscoveryUrl": { defaultValue: "", globalValue: "" },
			"infiniai.delay": { globalValue: 500 },
			"genstudio.delay": { defaultValue: 0, globalValue: 0 },
		});
		assert.deepEqual(config.get("modelRoutes"), []);
		assert.equal(config.get("modelDiscoveryUrl"), "");
		assert.equal(config.get("delay", 10), 0);
		assert.equal(config.has("delay"), true);
		assert.equal(config.has("unknown"), false);
		assert.equal(config.get("unknown", "fallback"), "fallback");
	});

	it("merges retry fields across scopes while replacing status code arrays", () => {
		const { config } = settings({
			"genstudio.retry": {
				defaultValue: { enabled: true, max_attempts: 3, interval_ms: 1000 },
				workspaceValue: { max_attempts: 5, status_codes: [] },
			},
			"infiniai.retry": { globalValue: { enabled: false, status_codes: [429] } },
		});
		assert.deepEqual(config.get("retry"), { enabled: false, max_attempts: 5, interval_ms: 1000, status_codes: [] });
	});

	it("supports reads without inspect when only legacy settings exist", () => {
		const { config } = settings({ "infiniai.baseUrl": { globalValue: "https://proxy.example/v1" } }, false);
		assert.equal(config.get("baseUrl", "fallback"), "https://proxy.example/v1");
		assert.equal(config.inspect("baseUrl"), undefined);
		assert.equal(config.has("baseUrl"), true);
	});

	it("writes the new name and clears deprecated values only on an explicit reset at that scope", async () => {
		const { config, writes } = settings({
			"infiniai.hiddenModels": { globalValue: ["old"] },
			"genstudio.hiddenModels": { globalValue: ["current"], workspaceValue: ["workspace"] },
		});
		await config.update("hiddenModels", [], 1);
		await config.update("hiddenModels", undefined, false);
		await config.update("hiddenModels", undefined, 1);
		assert.deepEqual(writes, [
			["genstudio.hiddenModels", [], 1],
			["genstudio.hiddenModels", undefined, false],
			["infiniai.hiddenModels", undefined, 1],
			["genstudio.hiddenModels", undefined, 1],
		]);
	});
});
