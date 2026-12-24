import assert from "assert/strict";

const Module = require("module") as any;

class TestCancellationError extends Error {
	constructor() {
		super("Canceled");
		this.name = "CancellationError";
	}
}

function loadUtils(configValues: Record<string, unknown>) {
	const originalLoad = Module._load;
	const vscodeMock = {
		CancellationError: TestCancellationError,
		workspace: {
			getConfiguration: (section?: string) => ({
				get: (key: string, defaultValue?: unknown) => configValues[section ? section + "." + key : key] ?? defaultValue,
			}),
		},
	};
	delete require.cache[require.resolve("./utils")];
	Module._load = (request: string, parent: unknown, isMain: boolean) => {
		if (request === "vscode") {
			return vscodeMock;
		}
		return originalLoad(request, parent, isMain);
	};
	try {
		return require("./utils") as typeof import("./utils");
	} finally {
		Module._load = originalLoad;
	}
}

function token(cancelled = false) {
	return {
		get isCancellationRequested() {
			return cancelled;
		},
		onCancellationRequested: () => ({ dispose() {} }),
	};
}

describe("retry configuration", () => {
	it("reads genstudio.retry", () => {
		const utils = loadUtils({
			"genstudio.retry": {
				enabled: false,
				max_attempts: 7,
				interval_ms: 12,
				status_codes: [418],
			},
		});

		assert.deepEqual(utils.createRetryConfig(), {
			enabled: false,
			max_attempts: 7,
			interval_ms: 12,
			status_codes: [418],
		});
	});

	it("treats max_attempts as total attempts", async () => {
		const utils = loadUtils({
			"genstudio.retry": {
				enabled: true,
				max_attempts: 3,
				interval_ms: 1,
			},
		});
		let attempts = 0;

		await assert.rejects(
			() =>
				utils.executeWithRetry(
					async () => {
						attempts += 1;
						throw new utils.HttpError(429, "Too Many Requests", "");
					},
					utils.createRetryConfig(),
					token() as any
				),
			/HTTP 429/
		);
		assert.equal(attempts, 3);
	});

	it("keeps opaque continuation details private while recognizing quota and wait hints", async () => {
		const utils = loadUtils({});
		const error = await utils.readHttpErrorResponse(
			Response.json(
				{ error: { code: "insufficient_quota", message: "private token echo" } },
				{ status: 429, headers: { "retry-after-ms": "2100", "retry-after": "9" } }
			),
			true
		);
		assert.equal(error.retryAfterMs, 2100);
		assert.equal(error.retrySource, "retry-after-ms");
		assert.equal(error.quota, true);
		assert.doesNotMatch(error.message + JSON.stringify(error), /private|insufficient_quota/);
	});
	it("does not retry non-retryable HTTP errors", async () => {
		const utils = loadUtils({
			"genstudio.retry": {
				enabled: true,
				max_attempts: 3,
				interval_ms: 1,
			},
		});
		let attempts = 0;

		await assert.rejects(
			() =>
				utils.executeWithRetry(
					async () => {
						attempts += 1;
						throw new utils.HttpError(401, "Unauthorized", "");
					},
					utils.createRetryConfig(),
					token() as any
				),
			/HTTP 401/
		);
		assert.equal(attempts, 1);
	});

	it("retries HTTP 408 by default", async () => {
		const utils = loadUtils({
			"genstudio.retry": {
				enabled: true,
				max_attempts: 2,
				interval_ms: 1,
			},
		});
		let attempts = 0;

		await assert.rejects(
			() =>
				utils.executeWithRetry(
					async () => {
						attempts += 1;
						throw new utils.HttpError(408, "Request Timeout", "");
					},
					utils.createRetryConfig(),
					token() as any
				),
			/HTTP 408/
		);
		assert.equal(attempts, 2);
	});

	it("does not retry provider protocol errors", async () => {
		const utils = loadUtils({
			"genstudio.retry": {
				enabled: true,
				max_attempts: 3,
				interval_ms: 1,
			},
		});
		let attempts = 0;

		await assert.rejects(
			() =>
				utils.executeWithRetry(
					async () => {
						attempts += 1;
						throw new utils.ProviderProtocolError("bad stream");
					},
					utils.createRetryConfig(),
					token() as any
				),
			/bad stream/
		);
		assert.equal(attempts, 1);
	});
});

describe("gateway trace context", () => {
	it("formats trace identifiers from response headers in priority order", () => {
		const utils = loadUtils({});
		const trace = "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01";
		const headers = new Headers({
			"x-maas-request-id": "0cc175b9c0f1b6a831c399e269772661",
			traceresponse: trace,
		});

		assert.equal(
			utils.formatGatewayTraceContext(headers),
			"traceresponse=" + trace + " x-maas-request-id=0cc175b9c0f1b6a831c399e269772661"
		);
		assert.equal(utils.formatGatewayTraceContext(new Headers()), "");
		assert.equal(
			utils.formatGatewayTraceContext(
				new Headers({
					"x-request-id": "sensitive-fixture-XYZ",
					traceresponse: "sk-secret-data",
					"request-id": "https://example.org/secret",
				})
			),
			""
		);
	});

	it("attaches gateway trace context to HTTP errors", async () => {
		const utils = loadUtils({});
		const response = new Response('{"error":{"code":"InvalidParameter"}}', {
			status: 400,
			statusText: "Bad Request",
			headers: {
				traceresponse: "00-11111111111111111111111111111111-2222222222222222-01",
				"x-request-id": "req-1111111111111111",
			},
		});

		const error = await utils.readHttpErrorResponse(response);

		assert.equal(error.status, 400);
		assert.equal(
			error.traceContext,
			"traceresponse=00-11111111111111111111111111111111-2222222222222222-01 x-request-id=req-1111111111111111"
		);
		assert.match(
			error.message,
			/\[traceresponse=00-11111111111111111111111111111111-2222222222222222-01 x-request-id=req-1111111111111111\]$/
		);
	});

	it("keeps HTTP error messages unchanged when no trace headers exist", async () => {
		const utils = loadUtils({});
		const response = new Response("boom", { status: 500, statusText: "Server Error" });

		const error = await utils.readHttpErrorResponse(response);

		assert.equal(error.traceContext, undefined);
		assert.equal(error.message, "HTTP 500 Server Error: boom");
	});
});
