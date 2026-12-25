// Runs in a dedicated Node test process. Only the host is simulated. Discovery,
// routing, encrypted storage, history reconstruction, HTTP and SSE are production code.
const { registerHooks } = require("node:module");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { setTimeout: delay } = require("node:timers/promises");

const settings = {};
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
class EventEmitter {
	listeners = new Set();
	event = (fn) => {
		this.listeners.add(fn);
		return { dispose: () => this.listeners.delete(fn) };
	};
	fire(value) {
		for (const fn of this.listeners) fn(value);
	}
	dispose() {
		this.listeners.clear();
	}
}

const vscode = {
	EventEmitter,
	version: "node-harness",
	env: { appName: "Replay test" },
	CancellationTokenSource: class {
		token = token;
		cancel() {}
		dispose() {}
	},
	CancellationToken: { None: token },
	CancellationError: class extends Error {},
	ThemeIcon: class {},
	ThemeColor: class {},
	LanguageModelChatMessageRole: { User: 1, Assistant: 2, System: 3 },
	LanguageModelChatToolMode: { Auto: 1, Required: 2 },
	LanguageModelTextPart: class {
		constructor(value) {
			this.value = value;
		}
	},
	LanguageModelToolCallPart: class {
		constructor(callId, name, input) {
			Object.assign(this, { callId, name, input });
		}
	},
	LanguageModelToolResultPart: class {
		constructor(callId, content) {
			Object.assign(this, { callId, content });
		}
	},
	LanguageModelDataPart: class {
		constructor(data, mimeType) {
			Object.assign(this, { data, mimeType });
		}
	},
	l10n: { t: (s, ...args) => s.replace(/\{(\d+)\}/g, (_, i) => args[i]) },
	workspace: {
		getConfiguration: (section) => ({
			get: (k, d) => settings[section ? section + "." + k : k] ?? d,
			inspect: (k) => ({ globalValue: settings[section ? section + "." + k : k] }),
		}),
	},
	window: { showWarningMessage: async () => {}, showErrorMessage: async () => {} },
};

async function openProvider({
	baseUrl,
	workspace,
	servingWindow,
	key,
	diagnostics = false,
	legacyThinking,
	apiKey = "local-replay-only",
	statusBarItem = { show() {}, hide() {} },
}) {
	if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) throw Error("Local replay server required");
	Object.assign(settings, {
		"genstudio.modelDiscoveryUrl": baseUrl + "/v1/models",
		"genstudio.baseUrl": baseUrl + "/v1",
		"genstudio.anthropic.baseUrl": baseUrl,
		"genstudio.retry": { enabled: false },
	});
	const hook = registerHooks({
		resolve(specifier, context, next) {
			return specifier === "vscode"
				? { shortCircuit: true, url: pathToFileURL(__filename).href }
				: next(specifier, context);
		},
	});
	const { GenStudioChatModelProvider } = require("../../out/provider");
	const { initializeWindowReplay } = require("../../out/windowReplay");
	const { DiagnosticArchive } = require("../../out/diagnosticArchive");
	// The chat and marker files stay put while another window can serve the next request.
	const workspaceRoot = servingWindow ? join(workspace, "window-" + servingWindow) : workspace;
	const globalRoot = join(workspace, "global");
	const secrets = {
		get: async () => Buffer.from(key).toString("base64"),
		store: async () => {
			throw Error("Test key not installed");
		},
	};
	const warn = () => {
		throw Error("Encrypted replay storage unavailable");
	};
	await initializeWindowReplay(workspaceRoot, globalRoot, "localEncrypted", secrets, warn);
	const provider = new GenStudioChatModelProvider(
		"genstudio-replay-test",
		statusBarItem,
		{ appendLine() {} },
		undefined,
		"test",
		diagnostics ? new DiagnosticArchive(globalRoot, secrets, warn) : undefined,
		legacyThinking
	);
	const dispose = () => {
		provider.dispose();
		hook.deregister();
	};
	try {
		for (let i = 0; i < 600; i++) {
			const models = await provider.provideLanguageModelChatInformation(
				{ silent: true, configuration: { apiKey } },
				token
			);
			if (models.length) return { models, provider, token, vscode, dispose };
			await delay(30);
		}
		throw Error("Model discovery timed out");
	} catch (err) {
		dispose();
		throw err;
	}
}

// Each worker has a fresh host. Only the visible transcript crosses the process
// boundary. Recreate optional UI parts from the public offline fixture, without
// giving the host any signatures, redacted blocks or encrypted reasoning items.
function historyReader(history, hostThinking, summary) {
	const restored = history.length;
	if (hostThinking) {
		if (!["lost", "partial", "full"].includes(hostThinking)) throw Error("Unknown host thinking mode");
		vscode.LanguageModelThinkingPart = class {
			constructor(value, id, metadata) {
				Object.assign(this, { value, id, metadata });
			}
		};
	}
	return ({ role, parts }, index) => {
		const content = parts.map((p) => {
			if (p.kind === "call") return new vscode.LanguageModelToolCallPart(p.callId, p.name, p.input);
			const text = new vscode.LanguageModelTextPart(p.value);
			return p.kind === "result" ? new vscode.LanguageModelToolResultPart(p.callId, [text]) : text;
		});
		if (hostThinking && role === vscode.LanguageModelChatMessageRole.Assistant) {
			// In-process replies retain the whole display text. Only a restart
			// can drop a part or return just its first fragment.
			const mode = index < restored ? hostThinking : "full";
			const turn = (index + 1) / 2;
			const chunks = summary(turn);
			if (mode !== "lost") {
				const value = mode === "partial" ? chunks[0] : chunks;
				content.unshift(new vscode.LanguageModelThinkingPart(value, "ui-" + turn));
			}
		}
		return { role, content };
	};
}

module.exports = Object.assign(vscode, { openProvider, historyReader });
