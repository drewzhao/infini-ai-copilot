// Activate the real extension in a host that has no chat participant API.
// Node's test runner isolates this file from the other replay fixtures.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vscode from "./provider.cjs";
import { catalog } from "./mock-server/index.mjs";

const require = createRequire(import.meta.url);
const manifest = require("../../package.json");

test("native diagnostics and model actions work without a chat participant", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "genstudio-commands-"));
	const commands = new Map();
	const subscriptions = [];
	const disposable = () => ({ dispose() {} });
	const hook = registerHooks({
		resolve(specifier, context, next) {
			return specifier === "vscode"
				? { shortCircuit: true, url: new URL("./provider.cjs", import.meta.url).href }
				: next(specifier, context);
		},
	});
	t.after(async () => {
		for (const item of subscriptions.reverse()) item.dispose();
		hook.deregister();
		await rm(root, { recursive: true, force: true });
		assert.equal(commands.size, 0);
	});

	const token = vscode.CancellationToken.None;
	let provider, tree, report, displayed, confirmation;
	Object.assign(vscode, {
		Disposable: { from: (...items) => ({ dispose: () => items.forEach((item) => item.dispose()) }) },
		StatusBarAlignment: { Right: 2 },
		ProgressLocation: { Notification: 15 },
		LanguageStatusSeverity: { Information: 0 },
		languages: { createLanguageStatusItem: disposable },
		Uri: { from: ({ scheme, path }) => new URL(scheme + ":" + path), parse: (s) => new URL(s) },
		TreeItemCollapsibleState: { None: 0, Expanded: 2 },
		TreeItem: class {
			constructor(label) {
				this.label = label;
			}
		},
		MarkdownString: class {
			constructor(value) {
				this.value = value;
			}
		},
		lm: {
			registerLanguageModelChatProvider(vendor, value) {
				assert.equal(vendor, "infiniai");
				provider = value;
				return disposable();
			},
		},
		commands: {
			registerCommand(id, run) {
				assert.ok(!commands.has(id), id);
				commands.set(id, run);
				return { dispose: () => commands.delete(id) };
			},
			executeCommand: (id, ...args) => commands.get(id)(...args),
		},
	});
	Object.assign(vscode.workspace, {
		onDidChangeConfiguration: disposable,
		registerTextDocumentContentProvider(_, value) {
			report = value;
			return disposable();
		},
		openTextDocument: (uri) => report.provideTextDocumentContent(uri, token),
	});
	Object.assign(vscode.window, {
		createOutputChannel: () => ({ ...disposable(), info() {}, warn() {}, debug() {}, appendLine() {} }),
		createStatusBarItem: () => ({ ...disposable(), show() {} }),
		onDidChangeActiveColorTheme: disposable,
		registerWebviewViewProvider: disposable,
		createTreeView(id, { treeDataProvider }) {
			assert.equal(id, "infiniai.modelsView");
			tree = treeDataProvider;
			return disposable();
		},
		showTextDocument: (text) => {
			displayed = text;
		},
		showWarningMessage: (message, options) => {
			if (options.modal) confirmation = message;
		},
	});
	const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(catalog(["fixture"])));
	const extension = require("../../out/extension");
	const context = {
		extension: { packageJSON: manifest },
		globalStorageUri: { fsPath: root },
		globalState: { get: (_, fallback) => fallback },
		secrets: { get: async () => Buffer.alloc(32, 7).toString("base64"), onDidChange: disposable },
		subscriptions,
	};
	await extension.activate(context);
	for (const { command } of manifest.contributes.commands) assert.ok(commands.has(command), command);
	for (const event of manifest.activationEvents) {
		if (event.startsWith("onCommand:")) assert.ok(commands.has(event.slice("onCommand:".length)), event);
	}
	assert.ok(!commands.has("infiniai.showDiagnostics"));
	const roots = await tree.getChildren();
	const children = (kind) => tree.getChildren(roots.find((root) => root.kind === kind));
	const actions = (await children("actions-root")).map((item) => tree.getTreeItem(item).command.command);
	assert.deepEqual(actions, [
		"genstudio.showDiagnostics",
		"genstudio.copyDiagnosticReport",
		"genstudio.testModelConnection",
		"genstudio.refreshModels",
		"genstudio.manageThinkingReplayCache",
		"genstudio.openLogs",
	]);
	await commands.get("genstudio.showDiagnostics")();
	assert.match(displayed, /Provider groups: 0/);
	assert.equal(fetch.mock.callCount(), 0);
	const discovered = new Promise((resolve) => provider.onDidChangeLanguageModelChatInformation(resolve));
	await provider.provideLanguageModelChatInformation(
		{ silent: true, configuration: { apiKey: "sk-fixture-secret" } },
		token
	);
	await discovered;
	const [model] = await children("models-root");
	assert.equal(model.id, "fixture");
	const item = tree.getTreeItem(model);
	assert.equal(item.contextValue, "genstudio.model.visible");
	assert.match(item.description, /OpenAI Chat Completions/);
	assert.doesNotMatch(JSON.stringify(item), /sk-fixture-secret/);
	assert.ok(!JSON.stringify(item).includes(model.connectionId));
	await commands.get("genstudio.testModelConnection")(model);
	assert.match(confirmation, /fixture/);
	await commands.get("genstudio.showDiagnostics")();
	assert.match(displayed, /Cached models: 1/);
	assert.equal(fetch.mock.callCount(), 1, "only model discovery should have sent a request");
	assert.deepEqual(provider.getRecentRequests().recent, [], "declining a test must not add a request");

	const copies = [];
	vscode.env.clipboard = { writeText: async (text) => copies.push(JSON.parse(text)) };
	Object.assign(vscode.window, {
		withProgress: (_, work) => work({}, token),
		showInformationMessage: async () => {},
		showWarningMessage: async (_, options, action) => options.modal ? action : undefined,
		showErrorMessage: async (_, ...actions) => actions.find((label) => label === "Copy Diagnostic Report"),
	});
	const trace = "00-" + "b".repeat(32) + "-" + "a".repeat(16) + "-01";
	fetch.mock.mockImplementation(async () =>
		new Response("sensitive error body", { status: 400, headers: { traceresponse: trace } })
	);
	await commands.get("genstudio.testModelConnection")(model);
	assert.equal(copies.length, 1);
	const first = copies[0].request;
	assert.equal(first.kind, "connection_test");
	assert.equal(first.attempts[0].httpStatus, 400);
	assert.equal(first.attempts[0].trace, "traceresponse=" + trace);
	assert.doesNotMatch(JSON.stringify(first), /sensitive|sk-fixture-secret/);
	fetch.mock.mockImplementation(async () => Response.json({}));
	await commands.get("genstudio.testModelConnection")(model);
	assert.equal(provider.getRecentRequests().recent[0].outcome, "completed");
	const select = async (size) => {
		vscode.window.showQuickPick = async (choices) => {
			assert.equal(choices.length, size);
			assert.match(choices[0].label, /Test Connection/);
			return choices[0];
		};
		await commands.get("genstudio.copyDiagnosticReport")();
		assert.deepEqual(copies.at(-1), copies[0]);
	};
	await select(2);
	await extension.deactivate();
	for (const item of subscriptions.splice(0).reverse()) item.dispose();
	vscode.version = "another-host";
	await extension.activate({ ...context, extension: { packageJSON: { ...manifest, version: "next" } } });
	assert.equal(provider.getRecentRequests().recent.length, 0);
	await commands.get("genstudio.showDiagnostics")();
	assert.ok(displayed.includes(trace));
	await select(1);
	assert.equal(copies.length, 3, "one click, one picker and one restored report");
	vscode.window.showWarningMessage = async () => undefined;
	await commands.get("genstudio.clearDiagnosticHistory")();
	assert.equal((await provider.getRequestHistory()).failures.length, 1);
	vscode.window.showWarningMessage = async (_, options, action) => options.modal ? action : undefined;
	await commands.get("genstudio.clearDiagnosticHistory")();
	assert.deepEqual(await provider.getRequestHistory(), { recent: [], failures: [] });
	assert.equal(fetch.mock.callCount(), 3, "diagnostics never trigger another API request");
	await extension.deactivate();
});
