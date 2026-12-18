import assert from "assert/strict";
import type { GenStudioChatModelProvider, GenStudioModelDescription } from "./provider";
import type { ProtocolSwitchTransport } from "./route";

type Selection = ProtocolSwitchTransport | "reset";

async function switchProtocol(
	selection: Selection,
	confirm: boolean,
	overrides: Partial<GenStudioModelDescription> = {}
) {
	const model = {
		id: "test-model",
		group: "Test",
		transport: "responses",
		defaultTransport: "responses",
		warnOnChatTools: true,
		...overrides,
	};
	const events: unknown[] = [];
	let chatWarning: string | undefined;
	let switchCommand!: (node: unknown) => Promise<void>;
	const host = {
		ConfigurationTarget: { Global: 1 },
		QuickPickItemKind: { Separator: -1 },
		Disposable: { from() {} },
		EventEmitter: class {
			fire() {
				events.push("refresh");
			}
		},
		CancellationTokenSource: class {
			dispose() {}
		},
		l10n: { t: (message: string, id: string) => message.replace("{0}", id) },
		commands: {
			registerCommand(command: string, handler: typeof switchCommand) {
				if (command === "genstudio.switchModelProtocol") switchCommand = handler;
			},
		},
		workspace: {
			onDidChangeConfiguration() {},
			getConfiguration: (section: string) => ({
				get: () => [],
				update: (name: string, value: unknown, target: number) => events.push([section, name, value, target]),
			}),
		},
		window: {
			createTreeView() {},
			showQuickPick(items: { reset?: boolean; transport?: string; detail?: string }[]) {
				chatWarning = items.find((item) => item.transport === "openai")?.detail;
				if (model.warnOnChatTools) assert.match(chatWarning ?? "", /Tool requests.*fail.*reasoning.*Responses/);
				else assert.equal(chatWarning, undefined);
				assert.ok(items.every((item) => item.transport === "openai" || !item.detail));
				return items.find((item) => (selection === "reset" ? item.reset : item.transport === selection));
			},
			showWarningMessage(title: string, options: { modal: boolean; detail: string }, action: string) {
				assert.equal(options.modal, true);
				assert.match(title, /test-model.*Chat Completions/);
				assert.equal(options.detail, chatWarning);
				assert.match(action, /Chat Completions/);
				events.push("warn");
				return confirm ? action : undefined;
			},
			showInformationMessage() {
				events.push("info");
			},
		},
	};
	const provider = {
		getModelDescriptions: async () => [model],
		onDidChangeLanguageModelChatInformation() {},
		switchDeploymentProtocol: (...args: unknown[]) => events.push(["deployment", ...args]),
	} as unknown as GenStudioChatModelProvider;

	const Module = require("module");
	const original = Module._load;
	const saved = new Map<string, NodeModule | undefined>();
	for (const path of [
		"./views/modelsView",
		"./views/formatTransport",
		"./testConnection",
		"./providerGroupOnboarding",
		"./modelVisibility",
		"./utils",
		"./route",
	]) {
		const id = require.resolve(path);
		saved.set(id, require.cache[id]);
		delete require.cache[id];
	}
	Module._load = (id: string, ...args: unknown[]) => (id === "vscode" ? host : original(id, ...args));
	try {
		const view = require("./views/modelsView") as typeof import("./views/modelsView");
		view.registerGenStudioModelsTreeView(provider);
		await switchCommand({ kind: "model", group: model.group, id: model.id });
		return events;
	} finally {
		Module._load = original;
		for (const [id, previous] of saved) {
			if (previous) require.cache[id] = previous;
			else delete require.cache[id];
		}
	}
}

describe("Models view protocol switch", () => {
	it("requires confirmation before writing either a user or deployment Chat override", async () => {
		const deployment = { deploymentId: "cloud" };
		assert.deepEqual(await switchProtocol("openai", false), ["warn"]);
		assert.deepEqual(await switchProtocol("openai", false, deployment), ["warn"]);
		assert.deepEqual(await switchProtocol("openai", true), [
			"warn",
			["genstudio", "modelRoutes", [{ pattern: "test-model", transport: "openai" }], 1],
			"refresh",
			"info",
		]);
		assert.deepEqual(await switchProtocol("openai", true, deployment), [
			"warn",
			["deployment", "cloud", "test-model", "openai"],
			"refresh",
			"info",
		]);
	});

	it("offers native Gemini for matching models and deployments without adding it to unrelated models", async () => {
		const native = {
			id: "gemini-example",
			transport: "vertex" as const,
			defaultTransport: "vertex" as const,
			warnOnChatTools: false,
		};
		assert.deepEqual(await switchProtocol("vertex", true, native), [
			["genstudio", "modelRoutes", [{ pattern: native.id, transport: "vertex" }], 1],
			"refresh",
			"info",
		]);
		assert.deepEqual(await switchProtocol("vertex", true, { ...native, transport: "openai", deploymentId: "test" }), [
			["deployment", "test", native.id, "vertex"],
			"refresh",
			"info",
		]);
		assert.deepEqual(await switchProtocol("vertex", true, { supportedTransports: ["vertex"] }), [
			["genstudio", "modelRoutes", [{ pattern: "test-model", transport: "vertex" }], 1],
			"refresh",
			"info",
		]);
		assert.deepEqual(await switchProtocol("vertex", true), []);
	});
	it("also warns before reset exposes a wildcard Chat route", async () => {
		const events = await switchProtocol("reset", false, {
			deploymentId: "cloud",
			deploymentRoutes: [
				{ pattern: "test-model", transport: "responses" },
				{ pattern: "*", transport: "openai" },
			],
		});
		assert.deepEqual(events, ["warn"]);
	});

	it("leaves other models, other target protocols and unchanged Chat routes alone", async () => {
		for (const events of [
			await switchProtocol("openai", false, { warnOnChatTools: undefined }),
			await switchProtocol("openai", false, { transport: "openai" }),
			await switchProtocol("anthropic", false),
			await switchProtocol("responses", false, { transport: "openai" }),
		]) {
			assert.equal(events.includes("warn"), false);
			assert.deepEqual(events.slice(1), ["refresh", "info"]);
		}
	});
});
