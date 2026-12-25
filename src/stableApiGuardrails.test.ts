import assert from "assert/strict";
import { readdirSync, readFileSync, statSync } from "fs";
import path from "path";

import { BUILT_IN_GENSTUDIO_MODEL_METADATA } from "./generated/genstudioCatalogMetadata.generated";

const REPO_ROOT = process.cwd();
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, "package.json");
const RUNTIME_SOURCE_ROOT = path.join(REPO_ROOT, "src");

const {
	capabilityFields,
	manifestViolations,
	metadataFields,
	runtimeViolations,
	sourceViolations,
} = require("../scripts/stable-api-policy.mjs");
const { checkPackage } = require("../scripts/validate-stable-vsix.mjs");

function readPackageJson(): Record<string, any> {
	return JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8"));
}

function walkFiles(root: string): string[] {
	const result: string[] = [];
	for (const entry of readdirSync(root)) {
		const fullPath = path.join(root, entry);
		const stat = statSync(fullPath);
		if (stat.isDirectory()) {
			result.push(...walkFiles(fullPath));
		} else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
			result.push(fullPath);
		}
	}
	return result;
}

function findObjectPathsWithKey(value: unknown, key: string, prefix = "$"): string[] {
	if (!value || typeof value !== "object") {
		return [];
	}
	if (Array.isArray(value)) {
		return value.flatMap((item, index) => findObjectPathsWithKey(item, key, `${prefix}[${index}]`));
	}
	const record = value as Record<string, unknown>;
	return [
		...(Object.prototype.hasOwnProperty.call(record, key) ? [`${prefix}.${key}`] : []),
		...Object.entries(record).flatMap(([childKey, child]) =>
			findObjectPathsWithKey(child, key, `${prefix}.${childKey}`)
		),
	];
}

describe("GenStudio upgrade compatibility", () => {
	it("preserves extension, vendor and view identities without registering a chat participant", () => {
		const pkg = readPackageJson();
		assert.equal(pkg.publisher + "." + pkg.name, "drewzhao.infiniai-copilot");
		const { languageModelChatProviders, chatParticipants, viewsContainers } = pkg.contributes;
		assert.deepEqual(
			languageModelChatProviders.map(({ vendor, displayName }: Record<string, string>) => [vendor, displayName]),
			[["infiniai", "GenStudio"]]
		);
		assert.equal(chatParticipants, undefined);
		assert.ok(pkg.contributes.views.infiniai.some((view: { id: string }) => view.id === "infiniai.modelsView"));
		for (const file of walkFiles(RUNTIME_SOURCE_ROOT)) {
			assert.doesNotMatch(readFileSync(file, "utf8"), /\bcreateChatParticipant\b/, file);
		}
		assert.equal(viewsContainers.activitybar[0].title, "GenStudio");
		for (const file of ["package.nls.json", "package.nls.zh-cn.json"]) {
			const labels = JSON.parse(readFileSync(path.join(REPO_ROOT, file), "utf8"));
			assert.equal(labels["extension.displayName"], "GenStudio Provider for Copilot");
			assert.ok(labels["configuration.legacy.description"]);
			assert.match(labels["walkthrough.addProviderGroup.description"], /command:genstudio\.addProviderGroup/);
		}
	});

	it("exposes native commands in the Models view and tests visible and hidden models", () => {
		const { commands, menus } = readPackageJson().contributes;
		for (const id of ["showDiagnostics", "copyDiagnosticReport", "clearDiagnosticHistory", "testModelConnection"]) {
			const command = "genstudio." + id;
			const title = "command." + id + ".title";
			const entries = commands.filter((item: { command: string }) => item.command === command);
			assert.equal(entries.length, 1);
			assert.equal(entries[0].title, "%" + title + "%");
			for (const file of ["package.nls.json", "package.nls.zh-cn.json"]) {
				const labels = JSON.parse(readFileSync(path.join(REPO_ROOT, file), "utf8"));
				assert.ok(labels[title]);
				assert.ok(!Object.keys(labels).some((key) => key.startsWith("participant.")));
			}
			assert.ok(
				menus["view/title"].some(
					(item: Record<string, string>) => item.command === command && item.when === "view == infiniai.modelsView"
				)
			);
		}
		for (const visibility of ["visible", "hidden"]) {
			assert.ok(
				menus["view/item/context"].some(
					(item: Record<string, string>) =>
						item.command === "genstudio.testModelConnection" &&
						item.when === "view == infiniai.modelsView && viewItem == genstudio.model." + visibility
				)
			);
		}
	});

	it("keeps legacy shortcut activation without adding duplicate command palette entries", () => {
		const { contributes, activationEvents } = readPackageJson();
		for (const { command, category } of contributes.commands) {
			assert.match(command, /^genstudio\./);
			assert.equal(category, "GenStudio");
			const isNew = [
				"genstudio.showDiagnostics",
				"genstudio.copyDiagnosticReport",
				"genstudio.clearDiagnosticHistory",
				"genstudio.testModelConnection",
			].includes(command);
			assert.equal(
				activationEvents.includes("onCommand:" + command.replace(/^genstudio\./, "infiniai.")),
				!isNew,
				command
			);
		}
	});

	it("promotes the gateway and keeps only split endpoints and pacing as legacy GenStudio settings", () => {
		const { properties } = readPackageJson().contributes.configuration;
		const gateway = properties["genstudio.gatewayUrl"];
		assert.equal(gateway.scope, "application");
		assert.equal(gateway.default, "");
		assert.equal(gateway.order, 1);
		const names = ["anthropic.baseUrl", "baseUrl", "delay", "modelDiscoveryUrl"];
		const deprecated = Object.keys(properties).filter(
			(key) =>
				key.startsWith("genstudio.") &&
				(properties[key].deprecationMessage || properties[key].markdownDeprecationMessage)
		);
		assert.deepEqual(
			deprecated.sort(),
			names.map((name) => "genstudio." + name)
		);
		assert.equal(properties["genstudio.delay"].default, 0);
		assert.equal(properties["genstudio.delay"].minimum, 0);
		for (const file of ["package.nls.json", "package.nls.zh-cn.json"]) {
			const labels = JSON.parse(readFileSync(path.join(REPO_ROOT, file), "utf8"));
			for (const name of names) {
				const current = properties["genstudio." + name];
				const legacy = properties["infiniai." + name];
				for (const setting of [current, legacy]) {
					assert.equal(setting.deprecationMessageSeverity, "info", name);
					const hint = labels[setting.deprecationMessage.slice(1, -1)];
					assert.ok(hint && hint !== labels["configuration.legacy.description"], name);
					if (name === "delay") {
						assert.match(hint, /0/);
					} else {
						assert.match(hint, /genstudio\.gatewayUrl/);
						assert.match(labels[setting.markdownDeprecationMessage.slice(1, -1)], /`#genstudio\.gatewayUrl#`/);
					}
				}
			}
		}
	});

	it("keeps the previous settings registered at the original scope without shadowing new defaults", () => {
		const { properties } = readPackageJson().contributes.configuration;
		const legacyKeys = Object.keys(properties).filter((k) => k.startsWith("infiniai."));
		assert.equal(legacyKeys.length, 18);
		for (const key of legacyKeys) {
			const legacy = properties[key];
			const current = properties[key.replace(/^infiniai\./, "genstudio.")];
			assert.equal(legacy.type, current.type, key);
			assert.equal(legacy.scope, current.scope, key);
			assert.ok(legacy.deprecationMessage, key);
			assert.equal(legacy.default, undefined, key);
		}
	});
});

describe("Stable API guardrails", () => {
	it("uses only VS Code provider-group authentication", () => {
		const pkg = readPackageJson();
		assert.equal(pkg.contributes?.authentication, undefined);
		assert.equal(
			pkg.contributes?.commands?.some((command: Record<string, unknown>) =>
				["genstudio.setApikey", "genstudio.signOut"].includes(String(command.command))
			),
			false
		);
	});

	it("declares the unified endpoint defaults", () => {
		const pkg = readPackageJson();
		const properties = pkg.contributes?.configuration?.properties ?? {};
		assert.equal(properties["genstudio.baseUrl"]?.default, "https://cloud.infini-ai.com/maas/v1");
		assert.equal(properties["genstudio.anthropic.baseUrl"]?.default, "https://cloud.infini-ai.com/maas");
		assert.equal(properties["genstudio.modelDiscoveryUrl"]?.default, "");
		assert.equal(properties["genstudio.modelDiscoveryTimeoutMs"]?.default, 15000);
		assert.deepEqual(properties["genstudio.toolCallingModels"]?.default, []);
		assert.deepEqual(properties["genstudio.disableToolCallingModels"]?.default, []);
	});

	it("uses VS Code provider configuration instead of the deprecated management command", () => {
		const pkg = readPackageJson();
		const provider = pkg.contributes?.languageModelChatProviders?.find(
			(candidate: Record<string, unknown>) => candidate.vendor === "infiniai"
		);
		assert.ok(provider);
		assert.equal(Object.prototype.hasOwnProperty.call(provider, "managementCommand"), false);
		assert.deepEqual(provider.configuration, {
			type: "object",
			properties: {
				apiKey: {
					type: "string",
					secret: true,
					title: "%provider.configuration.apiKey.title%",
					description: "%provider.configuration.apiKey.description%",
				},
			},
			required: ["apiKey"],
		});
	});

	it("contributes guided provider-group onboarding without replacing VS Code credential management", () => {
		const pkg = readPackageJson();
		const commandIds = pkg.contributes?.commands?.map((command: Record<string, unknown>) => command.command) ?? [];
		assert.ok(commandIds.includes("genstudio.addProviderGroup"));

		const walkthrough = pkg.contributes?.walkthroughs?.find(
			(candidate: Record<string, unknown>) => candidate.id === "genstudio.gettingStarted"
		);
		assert.ok(walkthrough);
		const steps = walkthrough.steps as Array<Record<string, unknown>>;
		const providerGroupStep = steps.find((step) => step.id === "genstudio.gettingStarted.addProviderGroup") as Record<
			string,
			unknown
		>;
		assert.ok(providerGroupStep);
		assert.deepEqual(providerGroupStep.completionEvents, ["onCommand:genstudio.addProviderGroup"]);
		assert.equal((providerGroupStep.media as Record<string, unknown>).markdown, "walkthroughs/provider-group.md");
	});

	it("pins the intended Stable host floor and development typings", () => {
		const pkg = readPackageJson();
		assert.equal(pkg.engines?.vscode, "^1.130.0");
		assert.equal(pkg.devDependencies?.["@types/vscode"], "1.125.0");
	});

	it("keeps proposal flags and Copilot dependencies out of the manifest", () => {
		assert.deepEqual(manifestViolations(readPackageJson()), []);
		for (const key of ["enabledApiProposals", "enableProposedApi"]) {
			assert.deepEqual(manifestViolations({ [key]: false }), [key]);
		}
		const dependency = "github.copilot-chat";
		assert.deepEqual(manifestViolations({ extensionDependencies: [dependency] }), [dependency]);
	});

	it("keeps replay independent of proposed thinking parts and Copilot resume flags", () => {
		for (const file of walkFiles(RUNTIME_SOURCE_ROOT)) {
			const content = readFileSync(file, "utf8");
			assert.doesNotMatch(content, /COPILOT_STRIP_REASONING_ON_RESUME/, file);
			if (/replay/i.test(path.basename(file))) {
				assert.doesNotMatch(content, /proposedApi|LanguageModelThinkingPart|vscode\.proposed/, file);
			}
		}
	});

	it("keeps replay persistence a user choice that workspace settings cannot override", () => {
		const settings = readPackageJson().contributes.configuration;
		const replay = (Array.isArray(settings) ? settings : [settings])
			.map((section) => section.properties?.["genstudio.thinkingReplayStore"])
			.find(Boolean);
		assert.equal(replay?.scope, "application");
		assert.equal(replay?.default, "localEncrypted");
		assert.deepEqual(replay?.enum, ["localEncrypted", "memory"]);
	});

	it("does not ship hard-gated language model metadata fields", () => {
		for (const field of metadataFields) {
			const paths = findObjectPathsWithKey(BUILT_IN_GENSTUDIO_MODEL_METADATA, field);
			assert.deepEqual(paths, [], `${field} must not appear in built-in model metadata`);
		}
		for (const [id, model] of Object.entries(BUILT_IN_GENSTUDIO_MODEL_METADATA)) {
			for (const field of capabilityFields) {
				assert.ok(!Object.hasOwn(model.capabilities ?? {}, field), `${id}.capabilities.${field}`);
			}
		}
	});

	it("limits proposed API declarations and runtime references to the existing probe", () => {
		assert.deepEqual(sourceViolations(REPO_ROOT), []);
		for (const expression of [
			"require('./proposedApi')",
			"vscode.LanguageModelThinkingPart",
			"vscode['LanguageModelChatApiType']",
			"vscode.lm.getModelProxy()",
			"getThinkingPartCtor()",
			"hasThinkingPartApi()",
			"process.env.COPILOT_STRIP_REASONING_ON_RESUME",
		]) {
			assert.ok(runtimeViolations("extension/out/replay.js", expression).length, expression);
		}
		assert.deepEqual(runtimeViolations("src/commonApi.ts", "getThinkingPartCtor()"), []);
		assert.ok(runtimeViolations("src/commonApi.ts", "getThinkingPartCtor(); getThinkingPartCtor()").length);
		assert.ok(runtimeViolations("src/openai/openaiApi.ts", "new vscode.LanguageModelThinkingPart()").length);
	});

	it("distinguishes gated capabilities from protocol values and comments", () => {
		const check = (code: string) => runtimeViolations("src/provider.ts", code);
		for (const field of ["apiType", "adaptiveThinking"]) {
			for (const code of [
				`const model = { capabilities: { ${field}: false } }`,
				`const model = { capabilities: { ...(flag && { ${field} }) } }`,
				`model.capabilities?.${field}`,
				`model["capabilities"]["${field}"] = 1`,
				`const { ${field} } = model.capabilities`,
			]) {
				assert.ok(check(code).length, code);
			}
			assert.deepEqual(check(`const payload = { ${field}: true }; // model.capabilities.${field}`), []);
			assert.deepEqual(check(`const model = { capabilities: { toolCalling: payload.${field} } }`), []);
		}
	});

	it("checks both packaged manifests and shipped code independently of the source tree", async () => {
		const pkg = readPackageJson();
		const xml = (proposal = "") =>
			Buffer.from(`<PackageManifest><Metadata>
				<Identity Id="${pkg.name}" Publisher="${pkg.publisher}" Version="${pkg.version}" />
				<Properties><Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="${proposal}" /></Properties>
			</Metadata></PackageManifest>`);
		const files = new Map([
			["extension/package.json", Buffer.from(JSON.stringify(pkg))],
			["extension.vsixmanifest", xml()],
			["extension/out/extension.js", Buffer.from("require('vscode').lm.registerLanguageModelChatProvider()")],
		]);
		assert.deepEqual(await checkPackage(files), ["extension/out/extension.js"]);
		await assert.rejects(checkPackage(new Map(files).set("extension.vsixmanifest", xml("chatProvider"))), /proposed/);
		const badManifest = Buffer.from(JSON.stringify({ ...pkg, enabledApiProposals: ["chatProvider"] }));
		await assert.rejects(checkPackage(new Map(files).set("extension/package.json", badManifest)), /manifest/);
		const badCode = Buffer.from("vscode.LanguageModelThinkingPart");
		await assert.rejects(checkPackage(new Map(files).set("extension/out/extra.js", badCode)), /extra.js/);
		await assert.rejects(checkPackage(new Map(files).set("extension/out/extra.test.js", Buffer.alloc(0))), /test.js/);
		files.delete("extension/out/extension.js");
		await assert.rejects(checkPackage(files), /entry point/);
	});
});
