import assert from "assert/strict";

const Module = require("module") as any;
const copyLabel = "复制排障信息";

function loadErrorActions(choice?: string) {
	const originalLoad = Module._load;
	const notifications: { severity: string; message: string; buttons: string[] }[] = [];
	const commands: string[][] = [];
	const opened: string[] = [];
	const notify =
		(severity: string) =>
		async (message: string, ...buttons: string[]) => {
			notifications.push({ severity, message, buttons });
			return choice && buttons.includes(choice) ? choice : undefined;
		};
	const vscodeMock = {
		CancellationError: class CancellationError extends Error {},
		window: {
			showErrorMessage: notify("error"),
			showWarningMessage: notify("warning"),
		},
		commands: {
			executeCommand: async (...args: string[]) => commands.push(args),
		},
		env: {
			openExternal: async (url: string) => opened.push(url),
		},
		Uri: {
			parse: (value: string) => value,
		},
		l10n: {
			t: (message: string, ...args: unknown[]) =>
				message === "Copy Diagnostic Report"
					? copyLabel
					: message.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])),
		},
	};
	const paths = ["./utils", "./errorActions"].map((id) => require.resolve(id));
	const previous = paths.map((path) => require.cache[path]);
	paths.forEach((path) => delete require.cache[path]);
	Module._load = (request: string, parent: unknown, isMain: boolean) => {
		if (request === "vscode") {
			return vscodeMock;
		}
		return originalLoad(request, parent, isMain);
	};
	try {
		return {
			notifications,
			commands,
			opened,
			CancellationError: vscodeMock.CancellationError,
			utils: require("./utils") as typeof import("./utils"),
			actions: require("./errorActions") as typeof import("./errorActions"),
		};
	} finally {
		Module._load = originalLoad;
		paths.forEach((path, i) => {
			if (previous[i]) require.cache[path] = previous[i];
			else delete require.cache[path];
		});
	}
}

describe("GenStudio actionable error classification", () => {
	it("treats the live 503 Wrong Bearer Token response as an authentication rejection", () => {
		const { actions, utils } = loadErrorActions();
		const error = new utils.HttpError(503, "Service Unavailable", '{"code":60000,"msg":"Wrong Bearer Token"}');

		assert.equal(actions.categorizeError(error)?.category, "auth");
	});

	it("treats the live localized invalid-key response as an authentication rejection", () => {
		const { actions, utils } = loadErrorActions();
		const error = new utils.HttpError(401, "Unauthorized", '{"code":10009,"msg":"请使用正确的api key进行请求"}');

		assert.equal(actions.categorizeError(error)?.category, "auth");
	});

	it("shows account guidance for an exhausted 429 even when the text includes API key", async () => {
		const { actions, utils, notifications } = loadErrorActions();
		const error = new utils.RateLimitError("Too Many Requests", "API key insufficient_quota");
		assert.equal(actions.categorizeError(error)?.category, "quota");
		await actions.surfaceActionableError(error);
		assert.match(notifications[0].message, /quota/);
		assert.doesNotMatch(notifications[0].message, /insufficient_quota/);
		const wait = new utils.RateLimitError("Too Many Requests", "requests per minute", 60000);
		await actions.surfaceActionableError(wait);
		assert.match(notifications[1].message, /60s/);
	});

	it("keeps an unrelated 503 in the server category", () => {
		const { actions, utils } = loadErrorActions();
		const error = new utils.HttpError(503, "Service Unavailable", "upstream unavailable");

		assert.equal(actions.categorizeError(error)?.category, "server");
	});
});

describe("GenStudio request failure notifications", () => {
	it("offers a localized report action exactly once without showing raw errors or claiming retries", async () => {
		const { actions, utils, notifications, commands, opened } = loadErrorActions(copyLabel);
		const detail = "private-detail";
		const cases = [
			[new utils.HttpError(401, detail, detail), /rejected/, ["Manage Models", "Get API Key"]],
			[new utils.HttpError(402, detail, detail), /quota/, ["Open Dashboard", "Manage Models"]],
			[new utils.RateLimitError(detail, detail), /rate limit/, ["Open Settings"]],
			[new utils.NetworkError(detail), /Cannot reach/, ["Refresh Models", "Open Settings"]],
			[new utils.RequestTimeoutError(detail, 100), /timed out/, ["Refresh Models", "Open Settings"]],
			[new utils.HttpError(404, detail, "model " + detail), /selected model/, ["Refresh Models"]],
			[new utils.HttpError(503, detail, detail), /HTTP 503/, ["Open Dashboard"]],
			[new utils.HttpError(400, detail, detail), /HTTP 400/, ["Show Diagnostics"]],
			[new Error(detail), /request failed/, ["Show Diagnostics"]],
		] as const;
		for (const [error, expected, otherActions] of cases) {
			let copies = 0;
			const shown = await actions.surfaceActionableError(error, {
				copyDiagnosticReport: async () => {
					copies++;
				},
			});
			assert.equal(shown, true);
			assert.equal(notifications.length, 1);
			const notice = notifications.pop()!;
			assert.equal(notice.severity, error instanceof utils.RateLimitError ? "warning" : "error");
			assert.match(notice.message, expected);
			assert.doesNotMatch(notice.message, /private-detail|automati|retried|retries/i);
			assert.deepEqual(notice.buttons, [...otherActions, copyLabel]);
			assert.equal(copies, 1);
		}
		assert.deepEqual(commands, []);
		assert.deepEqual(opened, []);
	});

	it("ignores cancellations and does not copy when the notification is dismissed", async () => {
		const { actions, CancellationError, notifications } = loadErrorActions();
		const context = { copyDiagnosticReport: async () => assert.fail("unexpected copy") };
		assert.equal(await actions.surfaceActionableError(new CancellationError(), context), false);
		assert.equal(notifications.length, 0);
		assert.equal(await actions.surfaceActionableError(new Error(), context), true);
		assert.equal(notifications.length, 1);
	});

	it("keeps recovery actions independent of the diagnostic report", async () => {
		const context = { managed: true, copyDiagnosticReport: async () => assert.fail("unexpected copy") };
		const manage = loadErrorActions("Manage Models");
		await manage.actions.surfaceActionableError(new manage.utils.HttpError(403, "", ""), context);
		assert.deepEqual(manage.commands, [["genstudio.manageDeployments"]]);

		const dashboard = loadErrorActions("Open Dashboard");
		const dashboardUrl = "https://dashboard.example.invalid";
		await dashboard.actions.surfaceActionableError(new dashboard.utils.HttpError(402, "", ""), {
			...context,
			dashboardUrl,
		});
		assert.deepEqual(dashboard.opened, [dashboardUrl]);

		const diagnostics = loadErrorActions("Show Diagnostics");
		await diagnostics.actions.surfaceActionableError(new Error(), context);
		assert.deepEqual(diagnostics.commands, [["genstudio.showDiagnostics"]]);
	});

	it("keeps unknown failures quiet and omits copy when no report is available", async () => {
		const { actions, utils, notifications } = loadErrorActions();
		assert.equal(await actions.surfaceActionableError(new Error()), false);
		assert.equal(await actions.surfaceActionableError(new utils.HttpError(400, "", "")), false);
		assert.equal(await actions.surfaceActionableError(new utils.NetworkError("")), true);
		assert.equal(notifications.length, 1);
		assert.deepEqual(notifications[0].buttons, ["Refresh Models", "Open Settings"]);
	});
});
