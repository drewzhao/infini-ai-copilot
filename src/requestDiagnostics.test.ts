import assert from "node:assert/strict";
import { cacheRead, describeCacheRequest } from "./anthropic/cacheDiagnostics";
import { isNearInputLimit, RequestHistory, RequestRun, type RequestSummary } from "./requestDiagnostics";

function setup() {
	const writes: string[] = [];
	const notices: string[] = [];
	let command: () => Promise<void>;
	let choice: string | undefined;
	let picked = 0;
	let count = 0;
	const mock = {
		version: "1.151.0",
		l10n: { t: (s: string, ...args: string[]) => s.replace(/\{(\d+)\}/g, (_, n) => args[n]) },
		env: { clipboard: { writeText: async (text: string) => writes.push(text) } },
		commands: {
			registerCommand: (name: string, fn: () => Promise<void>) => {
				assert.equal(name, "genstudio.copyDiagnosticReport");
				command = fn;
			},
			executeCommand: async (name: string) => notices.push(name),
		},
		window: {
			showWarningMessage: async (s: string) => {
				notices.push(s);
				return choice;
			},
			showInformationMessage: async (s: string) => notices.push(s),
			showQuickPick: async (items: unknown[]) => {
				count = items.length;
				return items[picked];
			},
		},
	};
	const Module = require("module");
	const original = Module._load;
	const paths = ["./requestReport", "./views/formatTransport"].map((id) => require.resolve(id));
	const previous = paths.map((path) => require.cache[path]);
	paths.forEach((path) => delete require.cache[path]);
	Module._load = (id: string, ...args: unknown[]) => (id === "vscode" ? mock : original(id, ...args));
	try {
		const report = require("./requestReport") as typeof import("./requestReport");
		const history = new RequestHistory();
		report.registerRequestReport(() => history.snapshot(), "0.7.2");
		return {
			writes,
			notices,
			history,
			report,
			select: async (index: number) => {
				picked = index;
				await command();
				return count;
			},
			alert: (item: RequestSummary, answer?: string) => {
				choice = answer;
				return report.showRecoveryError(item, "0.7.2");
			},
		};
	} finally {
		Module._load = original;
		paths.forEach((path, i) => {
			if (previous[i]) require.cache[path] = previous[i];
			else delete require.cache[path];
		});
	}
}

function failure() {
	const run = new RequestRun("sk-do-not-copy");
	run.route("https://example.invalid/do-not-copy", "vertex");
	run.begin("initial");
	const stream = run.headers(
		200,
		new Headers({ "x-request-id": "do-not-copy", traceresponse: "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01" })
	)!;
	stream.observe(
		JSON.stringify({
			candidates: [
				{
					content: {
						parts: [
							{ text: "do-not-copy" },
							{ functionCall: { name: "do-not-copy", args: { value: "do-not-copy" } } },
							{ thoughtSignature: "do-not-copy" },
						],
					},
					finishReason: "STOP",
				},
			],
		})
	);
	run.decision("output_delivered");
	return run.finish(Object.assign(new Error("do-not-copy"), { name: "GeminiSignatureError" }));
}

describe("Window request diagnostics", () => {
	it("delivers only completed titles and withholds output-limited titles before closing the stream", () => {
		const run = new RequestRun("model");
		assert.equal(run.canDeliverTitle, false);
		run.title("title-initial");
		run.route("model", "openai");
		run.begin("initial");
		run.headers(200, new Headers())!.observe(JSON.stringify({ choices: [{ finish_reason: "stop" }] }));
		assert.equal(run.canDeliverTitle, true);
		run.incomplete();
		assert.equal(run.canDeliverTitle, false);

		for (const [protocol, event] of [
			["openai", { choices: [{ finish_reason: "length" }] }],
			["anthropic", { type: "message_delta", delta: { stop_reason: "max_tokens" } }],
			["responses", { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }],
			["vertex", { candidates: [{ finishReason: "MAX_TOKENS" }] }],
		] as const) {
			const limited = new RequestRun("model");
			limited.title("title-refinement");
			limited.route("model", protocol);
			limited.begin("initial");
			limited.headers(200, new Headers())!.observe(JSON.stringify(event));
			assert.equal(limited.canDeliverTitle, false, protocol);
		}
	});

	it("labels initial and revised titles in history and copies only the title policy", async () => {
		for (const [purpose, label] of [
			["title-initial", "Generate chat title (background)"],
			["title-refinement", "Refine chat title (background)"],
		] as const) {
			const { history, report, select, writes } = setup();
			const run = new RequestRun("qwen4-max");
			run.route("qwen4-max", "openai");
			run.title(purpose);
			run.thinking({ effective: "disabled", source: "title", pattern: "private", scope: "global" });
			run.context([{ role: 1, content: [{ value: "private prompt" }] }], 98304, 32768, 32);
			run.begin("initial");
			const record = run.finish();
			history.add(record);
			const text = report.requestLines(history.snapshot()).join("\n");
			assert.ok(text.includes(label));
			assert.match(text, /Thinking mode · Disabled · For chat titles only.*Host output limit 32/);
			assert.doesNotMatch(text, /private|Tools submitted: 0/);
			await select(0);
			const copied = JSON.parse(writes[0]).request;
			assert.equal(copied.kind, "chat");
			assert.equal(copied.purpose, purpose);
			assert.deepEqual(copied.thinking, { effective: "disabled", source: "title" });
			assert.doesNotMatch(writes[0], /private/);
		}
	});

	it("keeps the advertised, host and wire output limits distinct in copied diagnostics", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("qwen4-max");
		run.route("qwen4-max", "openai");
		run.context([], 1015808, 32768, 32768);
		run.chatOutputLimit(131072);
		run.begin("initial");
		history.add(run.finish());
		const text = report.requestLines(history.snapshot()).join("\n");
		assert.match(text, /Host output limit 32768.*Request output limit 131072/);
		await select(0);
		assert.deepEqual(JSON.parse(writes[0]).request.context, {
			maxInputTokens: 1015808,
			maxOutputTokens: 32768,
			hostMaxTokens: 32768,
			requestMaxTokens: 131072,
		});
	});

	it("flags measured input near the current mode's limit without raising a popup", async () => {
		const { history, report, select, writes, alert, notices } = setup();
		const run = new RequestRun("qwen4-max");
		run.route("qwen4-max", "openai");
		run.context([], 967232, 32768, 32768);
		run.chatInputLimit(983616, 1000000);
		run.begin("initial");
		const stream = run.headers(200, new Headers())!;
		stream.observe(
			JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 981198, completion_tokens: 15 } })
		);
		const item = run.finish();
		assert.equal(await alert(item), false);
		assert.deepEqual(notices, []);
		history.add(item);
		const text = report.requestLines(history.snapshot()).join("\n");
		assert.match(text, /Input limit 983616 · Context window 1000000/);
		assert.match(text, /Last API input\/output 981198\/15.*at least 95%/);
		await select(0);
		assert.deepEqual(JSON.parse(writes[0]).request.context, {
			maxInputTokens: 967232,
			maxOutputTokens: 32768,
			hostMaxTokens: 32768,
			inputLimit: 983616,
			contextLength: 1000000,
			nearInputLimit: true,
		});
		assert.equal(isNearInputLimit(934435, 983616), false);
		assert.equal(isNearInputLimit(934436, 983616), true);
		assert.equal(isNearInputLimit(934436, 991808), false);
		assert.equal(isNearInputLimit(0, 0), false);
		assert.equal(isNearInputLimit(Infinity, 983616), false);
	});

	it("does not use cumulative attempts, missing usage, or output counts as the last request's input", () => {
		for (const prompt_tokens of [undefined, 25000]) {
			const run = new RequestRun("qwen4-max");
			run.route("qwen4-max", "openai");
			run.chatInputLimit(983616, 1000000);
			run.begin("initial");
			run.headers(200, new Headers())!.observe(JSON.stringify({ usage: { prompt_tokens: 981198 } }));
			run.failedAttempt(new Error());
			run.begin("transport_retry");
			run.headers(200, new Headers())!.observe(JSON.stringify({ usage: { prompt_tokens, completion_tokens: 80 } }));
			assert.equal(run.finish().context?.nearInputLimit, undefined);
		}
	});

	it("recognizes Local background summaries separately from tool output, ordinary prompts and quoted examples", () => {
		const prompt =
			"The conversation has grown too large for the context window and must be compacted now.\nprivate\nYour ONLY task right now is to produce a comprehensive summary of the conversation so far.\n";
		const summary = "<conversation-summary>\nprivate\n</conversation-summary>";
		for (const [previous, last, expected] of [
			["user", prompt, true],
			["tool", prompt, true],
			["assistant", prompt, false],
			["user", "Quoted: " + prompt, false],
			["user", prompt + "more", false],
		] as const) {
			const run = new RequestRun("qwen4-max");
			run.route("qwen4-max", "openai");
			run.context([], 967232, 32768);
			run.chatInputLimit(983616, 1000000, [
				{ role: "system", content: "private" },
				{ role: "user", content: "context" },
				{ role: "user", content: summary },
				{ role: previous, content: "private" },
				{ role: "user", content: last },
			]);
			assert.equal(run.isSummaryRequest, expected);
			const item = run.finish();
			assert.equal(item.context?.compactedHistory, true);
			assert.doesNotMatch(JSON.stringify(item), /private/);
		}
		const normal = new RequestRun("qwen4-max");
		normal.route("qwen4-max", "openai");
		normal.chatInputLimit(983616, 1000000, [
			{ role: "user", content: "quoted " + summary },
			{ role: "tool", content: prompt },
		]);
		assert.deepEqual(normal.finish().context, { inputLimit: 983616, contextLength: 1000000, endsWithToolResult: true });
	});

	it("offers input-limit recovery without copying the response body or restarting a failed summary", async () => {
		for (const phase of ["normal", "tool", "summary"]) {
			const summary = phase === "summary";
			const { alert, writes, notices, report } = setup();
			const run = new RequestRun("qwen4-max");
			run.route("qwen4-max", "openai");
			const value = summary
				? "Please create a detailed summary of the conversation so far. The history is being compacted private, respond only with the summary text."
				: "private message";
			run.context([{ role: 1, content: [{ value }] }], 967232, 32768);
			run.chatInputLimit(983616, 1000000, phase === "tool" ? [{ role: "tool", content: "private tool result" }] : []);
			run.begin("initial");
			run.headers(400, new Headers());
			const err = Object.assign(new Error("private error"), {
				name: "HttpError",
				status: 400,
				body: JSON.stringify({ error: { message: "Range of input length should be [1, 983616] private body" } }),
			});
			run.failedAttempt(err);
			const item = run.finish(err);
			assert.equal(item.errorCode, "INPUT_LIMIT");
			assert.equal(item.attempts[0].errorCode, "INPUT_LIMIT");
			assert.equal(item.context?.nearInputLimit, undefined);
			assert.equal(await alert(item, "Copy Diagnostic Report"), true);
			assert.match(notices[0], summary ? /too long to summarize.*new chat/i : /\/compact.*new chat/);
			if (summary) assert.doesNotMatch(notices[0], /\/compact/);
			assert.equal(notices[0].includes("smaller excerpt"), phase === "tool");
			const text = report.requestLines({ recent: [], failures: [item] }).join("\n");
			assert.ok(text.includes(notices[0]));
			assert.doesNotMatch(text + writes[0], /private|Range of input/);
			assert.equal(JSON.parse(writes[0]).request.errorCode, "INPUT_LIMIT");
		}
	});

	it("keeps unrelated HTTP failures on the existing path", () => {
		const range = "Range of input length should be [1, 991808]";
		for (const [id, protocol, enabled, status, body] of [
			["qwen4-max", "openai", false, 400, range],
			["qwen4-max", "openai", true, 429, range],
			["qwen4-max", "openai", true, 400, "Range of output length should be [1, 991808]"],
			["qwen4-max", "anthropic", true, 400, range],
			["other", "openai", true, 400, range],
		] as const) {
			const run = new RequestRun(id);
			run.route(id, protocol);
			if (enabled) run.chatInputLimit(991808, 1000000);
			run.begin("initial");
			run.headers(status, new Headers());
			const item = run.finish(Object.assign(new Error(), { name: "HttpError", status, body }));
			assert.equal(item.errorCode, "HTTP");
		}
	});

	it("distinguishes the host title budget from the actual request limit", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("kimi-k3.1-pro");
		run.route("kimi-k3.1-pro", "openai");
		run.title("title-refinement");
		run.context([], 98304, 32768, 32);
		run.titleOutputLimit(256);
		run.begin("initial");
		history.add(run.finish());
		const text = report.requestLines(history.snapshot()).join("\n");
		assert.match(text, /Host output limit 32.*Title request output limit 256/);
		await select(0);
		const { context } = JSON.parse(writes[0]).request;
		assert.equal(context.hostMaxTokens, 32);
		assert.equal(context.titleMaxTokens, 256);
	});

	it("does not infer a title from the output cap or copy unknown purposes", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("model");
		run.context([], 98304, 32768, 32);
		const record = run.finish();
		assert.equal(record.purpose, undefined);
		Object.assign(record, { purpose: "private title" });
		history.add(record);
		const text = report.requestLines(history.snapshot()).join("\n");
		assert.match(text, /· Chat · model/);
		assert.doesNotMatch(text, /private|chat title/);
		await select(0);
		assert.equal("purpose" in JSON.parse(writes[0]).request, false);
		const test = new RequestRun("model", "connection_test");
		test.title("title-initial");
		assert.equal(test.finish().purpose, undefined);
	});

	it("recognizes a second compaction, reports actual Messages counters and omits all history", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("claude");
		run.route("claude", "anthropic");
		const historyText =
			"Some of the conversation history has been summarized to free up context.\n\n" +
			"You were originally given instructions from a user over one or more turns. Here were the user messages:\nprivate prompt";
		const instruction =
			"Please create a detailed summary of the conversation so far. The history is being compacted private data, respond only with the summary text.";
		run.context(
			[
				{ role: 1, content: [{ value: historyText }] },
				{ role: 2, content: [{ value: "private body" }] },
				{ role: 1, content: [{ value: instruction }] },
			],
			1015808,
			32768,
			4096
		);
		run.begin("initial");
		const wire = run.headers(200, new Headers())!;
		wire.observe(
			JSON.stringify({
				type: "message_start",
				message: { usage: { input_tokens: 3, cache_read_input_tokens: 500, cache_creation_input_tokens: 2 } },
			})
		);
		wire.observe(
			JSON.stringify({
				type: "message_delta",
				usage: { output_tokens: 30, output_tokens_details: { thinking_tokens: 12, raw: "private" } },
			})
		);
		wire.observe('{"type":"message_stop"}');
		const req = run.finish();
		history.add(req);
		const text = report.requestLines(history.snapshot()).join("\n");
		assert.match(text, /· Summarize chat history · claude/);
		assert.match(text, /Compaction instruction detected.*Compacted history prefix detected/);
		assert.match(text, /Advertised input\/output limits 1015808\/32768.*Host output limit 4096/);
		assert.match(text, /Last API input\/output 505\/30.*reasoning tokens 12/);
		assert.doesNotMatch(JSON.stringify(req), /private|currentTokens/);
		Object.assign(req.context!, { raw: "private header" });
		await select(0);
		assert.doesNotMatch(writes[0], /private|currentTokens/);
		assert.deepEqual(JSON.parse(writes[0]).request.context, {
			maxInputTokens: 1015808,
			maxOutputTokens: 32768,
			hostMaxTokens: 4096,
			summaryRequest: true,
			compactedHistory: true,
		});
	});
	it("does not treat a quoted instruction or tool output as compaction or infer missing counts", () => {
		const run = new RequestRun("model");
		const text =
			"Please create a detailed summary of the conversation so far. The history is being compacted private, respond only with the summary text.";
		run.context(
			[
				{ role: 1, content: [{ value: "quoted " + text }] },
				{ role: 2, content: [{ value: text }] },
				{ role: 1, content: [{ content: [{ value: text }] }] },
			],
			-1,
			0,
			"private"
		);
		assert.deepEqual(run.finish().context, {});
	});
	it("distinguishes replayed opaque content and signatures in the recent compacted request list", () => {
		for (const p of ["responses", "vertex"] as const) {
			const { history, report } = setup();
			const run = new RequestRun("model");
			run.route("model", p);
			run.replay({
				model: "model",
				protocol: p === "responses" ? "Responses" : "Gemini",
				createdAt: 1,
				delivery: "sending",
				thinking: "automatic",
				coverage: "missing",
				identified: true,
				ordinary: { eligible: 1, included: 0 },
				tools: { eligible: 0, included: 0 },
				empty: 2,
			});
			run.begin("initial");
			history.add(run.finish());
			const text = report.requestLines(history.snapshot()).join("\n");
			assert.match(
				text,
				p === "responses"
					? /encrypted_content.*Replies without tools: 0\/1/
					: /thoughtSignature.*Replies without tools: 0\/1/
			);
			assert.match(text, /\(excluded\): 2/);
		}
	});

	it("explains a probe timeout in old failure history without assuming a deadline or a server trace", async () => {
		const { report, writes } = setup();
		const run = new RequestRun("kimi-k3.1-pro", "tool_test");
		run.route("kimi-k3.1-pro", "openai");
		run.begin("tool_call");
		const old = run.finish(Object.assign(new Error("private"), { name: "RequestTimeoutError" }));
		delete old.attempts[0].timeout;
		const text = report.requestLines({ failures: [old], recent: [] }).join("\n");
		assert.match(text, /Requesting the tool call.*No HTTP response headers/);
		assert.doesNotMatch(text, /seconds|Returning the tool result/);
		await report.copyDiagnosticReport(old, "0.7.6");
		const [attempt] = JSON.parse(writes[0]).request.attempts;
		assert.deepEqual(attempt.timeout, { phase: "waiting_headers" });
		assert.equal(attempt.trace, undefined);
		assert.equal(old.attempts[0].timeout, undefined);
	});

	it("reports the last test step and its own deadline, with no timing on a cancelled or regular chat request", async () => {
		const { report, writes } = setup();
		const error = Object.assign(new Error("private"), { name: "RequestTimeoutError", timeoutMs: 30_000 });
		const run = new RequestRun("model", "tool_test");
		run.route("model", "anthropic");
		run.begin("tool_call");
		run.headers(200, new Headers())!.observe('{"type":"message_stop"}');
		run.begin("tool_result");
		run.headers(200, new Headers());
		const record = run.finish(error);
		const last = record.attempts[1];
		assert.deepEqual(last.timeout, { phase: "waiting_first_event", limitMs: 30_000 });
		Object.assign(last.timeout!, { phase: "private", raw: "private body" });
		const text = report.requestLines({ failures: [record], recent: [] }).join("\n");
		assert.match(text, /Returning the tool result.*30 seconds.*no complete streaming event/);
		await report.copyDiagnosticReport(record, "0.7.6");
		assert.doesNotMatch(writes[0] + text, /private/);
		assert.deepEqual(JSON.parse(writes[0]).request.attempts[1].timeout, {
			phase: "waiting_first_event",
			limitMs: 30_000,
		});
		for (const kind of ["chat", "connection_test"] as const) {
			const other = new RequestRun("model", kind);
			other.route("model", "openai");
			other.begin(kind === "chat" ? "initial" : kind);
			other.headers(200, new Headers())?.observe("[DONE]");
			const [attempt] = other.finish(error, kind === "connection_test").attempts;
			assert.equal(attempt.errorCode, kind === "chat" ? "TIMEOUT" : "CANCELLED");
			assert.equal(attempt.timeout, undefined);
			assert.equal(attempt.stream?.firstEventMs, undefined);
		}
	});

	it("keeps each trace and the retry decision when a rate-limited request succeeds", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("model");
		const first = "a".repeat(32);
		const second = "b".repeat(32);
		run.route("model", "openai");
		run.begin("initial");
		run.headers(429, new Headers({ "x-request-id": first }));
		run.failedAttempt(Object.assign(new Error("private body"), { name: "RateLimitError" }));
		const retry = { action: "retry", reason: "rate_limit", source: "retry-after-ms", delayMs: 1250 } as const;
		run.transportDecision({ ...retry });
		run.begin("transport_retry");
		run.headers(200, new Headers({ "x-request-id": second }));
		const completed = run.finish();
		history.add(completed);
		assert.equal(history.snapshot().failures.length, 0);
		assert.match(report.requestLines(history.snapshot()).join("\n"), /HTTP 429 → Completed after retry · HTTP 200/);
		assert.equal(completed.usage.retries.requests, 1);
		Object.assign(completed.attempts[0].transportDecision!, { raw: "private header" });
		await select(0);
		const { request } = JSON.parse(writes[0]);
		assert.equal(request.outcome, "completed");
		assert.deepEqual(request.attempts[0].transportDecision, retry);
		assert.equal(request.attempts[0].trace, "x-request-id=" + first);
		assert.equal(request.attempts[1].trace, "x-request-id=" + second);
		assert.equal(request.attempts[1].transportDecision, undefined);
		assert.doesNotMatch(writes[0], /private/);
	});
	it("distinguishes cancelling the planned wait from a second network attempt", () => {
		const { report } = setup();
		for (const explicit of [false, true]) {
			const run = new RequestRun("model");
			run.begin("initial");
			run.headers(429, new Headers());
			run.failedAttempt(Object.assign(new Error(), { name: "RateLimitError" }));
			const waiting = { reason: "rate_limit", source: "retry-after", delayMs: 8000 } as const;
			run.transportDecision({ ...waiting, action: "retry" });
			if (explicit) run.transportDecision({ reason: "rate_limit", action: "cancelled" });
			const record = run.finish(undefined, true);
			assert.equal(record.outcome, "cancelled");
			assert.equal(record.attempts[0].outcome, "failed");
			assert.equal(record.usage.retries.requests, 0);
			assert.deepEqual(record.attempts[0].transportDecision, { ...waiting, action: "cancelled" });
			assert.match(report.requestLines({ recent: [record], failures: [] }).join("\n"), /Retry cancelled/);
		}
	});
	it("shows the terminal decision and keeps Gemini recovery separate from transport retries", () => {
		const { report } = setup();
		const run = new RequestRun("model");
		run.route("model", "vertex");
		run.begin("initial");
		run.headers(200, new Headers());
		run.decision("retry");
		run.failedAttempt(Object.assign(new Error(), { name: "GeminiSignatureError" }));
		run.begin("signature_retry");
		run.headers(429, new Headers());
		const error = Object.assign(new Error(), { name: "RateLimitError" });
		run.failedAttempt(error);
		run.transportDecision({ reason: "quota", action: "stop" });
		const record = run.finish(error);
		assert.equal(record.attempts[0].retryDecision, "retry");
		assert.equal(record.attempts[0].transportDecision, undefined);
		assert.equal(record.attempts[1].retryDecision, undefined);
		assert.equal(record.outcome, "failed");
		assert.match(report.requestLines({ recent: [record], failures: [] }).join("\n"), /Quota exhausted/);
	});
	it("shows and copies the effective thinking mode with the winning setting and scope", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("deepseek-v4-flash");
		const decision = {
			effective: "disabled",
			source: "infiniai",
			scope: "workspace",
			pattern: "DeepSeek-v4*",
		} as const;
		run.thinking({ effective: "enabled", source: "profile" });
		run.thinking(decision);
		run.begin("initial");
		const record = run.finish();
		history.add(record);
		assert.match(
			report.requestLines(history.snapshot()).join("\n"),
			/Thinking mode · Disabled · Workspace settings · infiniai\.disableThinkingForModels · Matched DeepSeek-v4\*/
		);
		await select(0);
		assert.deepEqual(JSON.parse(writes[0]).request.thinking, decision);
		assert.match(
			report.formatThinkingDiagnostic({ effective: "auto", source: "default" }),
			/Automatic · Service default/
		);
		assert.match(
			report.formatThinkingDiagnostic({ effective: "disabled", source: "service" }),
			/Disabled · Unavailable for this model/
		);
		assert.match(
			report.formatThinkingDiagnostic({ effective: "enabled", source: "restored" }),
			/Enabled · Restored recommended settings/
		);
		assert.doesNotMatch(report.requestLines({ recent: [], failures: [failure()] }).join("\n"), /Thinking mode/);
	});
	it("excludes unrelated settings, private identifiers and unsafe thinking rules from reports", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("model");
		const decision = { effective: "disabled", source: "genstudio", scope: "global" } as const;
		const untrusted = { ...decision, pattern: "private-other-model", config: "private setting" };
		run.thinking(untrusted);
		const record = run.finish();
		assert.deepEqual(record.thinking, decision);
		Object.assign(record.thinking!, { pattern: "sk-private*", scope: "private scope", body: "private body" });
		history.add(record);
		assert.doesNotMatch(report.requestLines(history.snapshot()).join("\n"), /private/);
		await select(0);
		assert.deepEqual(JSON.parse(writes[0]).request.thinking, { effective: "disabled", source: "genstudio" });
		for (const pattern of [
			"sk-private*",
			"/Users/private",
			"gs-12345678-1234-1234-1234-123456789012/*",
			"*".repeat(129),
		]) {
			assert.doesNotMatch(report.formatThinkingDiagnostic({ ...decision, pattern }), /Matched/);
		}
		const invalid = new RequestRun("model");
		invalid.thinking(Object.assign({ ...decision }, { source: "private source" }));
		assert.equal(invalid.finish().thinking, undefined);
	});
	it("excludes deployment ids when a stale picker entry fails before routing", () => {
		const run = new RequestRun("gs-12345678-1234-1234-1234-123456789012/test-model");
		assert.equal(run.finish(new Error()).model, "test-model");
	});
	it("copies Gemini skip and retry counts separately without signature values", async () => {
		const { history, writes, select } = setup();
		const run = new RequestRun("gemini");
		run.route("gemini", "vertex");
		const snapshot = run.replay({
			model: "gemini",
			protocol: "Gemini",
			createdAt: Date.now(),
			delivery: "sending",
			thinking: "automatic",
			coverage: "partial",
			ordinary: { eligible: 3, included: 1 },
			tools: { eligible: 1, included: 1 },
			empty: 0,
			identified: true,
			skippedRejectedSignatures: 2,
		});
		const retry = {
			...snapshot,
			ordinary: { eligible: 3, included: 0 },
			omittedEmptySignatures: 1,
			rejectedSignatures: ["private signature"],
		};
		run.replay(retry);
		history.add(run.finish());
		await select(0);
		const { replay } = JSON.parse(writes[0]).request;
		assert.equal(replay.skippedRejectedSignatures, 2);
		assert.equal(replay.omittedEmptySignatures, 1);
		assert.doesNotMatch(writes[0], /private signature/);

		const invalid = new RequestRun("gemini");
		Object.assign(retry, { skippedRejectedSignatures: "private signature", omittedEmptySignatures: -1 });
		invalid.replay(retry);
		assert.doesNotMatch(
			JSON.stringify(invalid.finish()),
			/private signature|skippedRejectedSignatures|omittedEmptySignatures/
		);
	});
	it("reports separate Messages replay counts and excludes replies without a replayable block", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("model");
		run.route("model", "anthropic");
		const snapshot = run.replay({
			model: "model",
			protocol: "Messages",
			createdAt: Date.now(),
			delivery: "sending",
			thinking: "automatic",
			coverage: "partial",
			ordinary: { eligible: 3, included: 2 },
			tools: { eligible: 1, included: 1 },
			empty: 4,
			identified: true,
		});
		run.begin("initial");
		const request = run.finish();
		history.add(request);
		const text = report.requestLines(history.snapshot()).join("\n");
		assert.match(text, /Reasoning in the request body.*Replies without tools: 2\/3.*Tool turns: 1\/1/);
		assert.match(text, /Turns without a replayable thinking block \(excluded\): 4/);
		await select(0);
		const { replay } = JSON.parse(writes[0]).request;
		assert.deepEqual(replay.ordinary, snapshot.ordinary);
		assert.deepEqual(replay.tools, snapshot.tools);
		assert.equal(replay.empty, 4);
		const previous = { ...request, replay: { ...replay, ordinary: undefined, empty: undefined, identified: false } };
		const saved = report.requestLines({ recent: [], failures: [previous] }).join("\n");
		assert.match(saved, /Replies without tools are outside the replay scope.*Tool turns: 1/);
		assert.doesNotMatch(saved, /Tool turns: 1\/1|excluded/);
	});
	it("keeps confirmed empty Chat replies separate from missing replay in the copied report", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("model");
		run.route("model", "openai");
		run.replay({
			model: "model",
			protocol: "Chat Completions",
			createdAt: Date.now(),
			delivery: "sending",
			thinking: "on",
			coverage: "none",
			ordinary: { eligible: 0, included: 0 },
			tools: { eligible: 0, included: 0 },
			empty: 1,
			identified: true,
		});
		run.begin("initial");
		history.add(run.finish());
		await select(0);
		assert.equal(JSON.parse(writes[0]).request.replay.empty, 1);
		assert.match(
			report.requestLines(history.snapshot()).join("\n"),
			/Turns with no reasoning in the original response \(excluded\): 1/
		);
	});
	it("shows observed Chat cache counters without claiming an explicit TTL or prefix comparison", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("model");
		run.route("model", "openai");
		run.begin("initial");
		const wire = run.headers(200, new Headers())!;
		wire.observe(
			JSON.stringify({
				choices: [],
				usage: {
					prompt_tokens: 990,
					completion_tokens: 10,
					completion_tokens_details: { reasoning_tokens: 7 },
					prompt_tokens_details: {
						cached_tokens: 850,
						cache_creation_input_tokens: 105,
						cache_write_tokens: 105,
						cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 105, other: "private" },
					},
				},
			})
		);
		wire.observe("[DONE]");
		history.add(run.finish());
		const lines = report.requestLines(history.snapshot()).join("\n");
		assert.match(lines, /Input tokens 990.*Cache read share 85.86%/);
		assert.match(lines, /Prompt cache read 850 \/ written 105.*Reported writes \(5m \/ 1h\) 0 \/ 105/);
		assert.doesNotMatch(lines, /Requested cache TTL|another chat|cache was missed/);
		await select(0);
		const record = JSON.parse(writes[0]).request;
		assert.equal(record.usage.all.inputTokens, 990);
		assert.deepEqual(record.attempts[0].stream.usage, {
			inputTokens: 990,
			outputTokens: 10,
			reasoningTokens: 7,
			cachedTokens: 850,
			cacheWriteTokens: 105,
			cacheWrite5mTokens: 0,
			cacheWrite1hTokens: 105,
		});
		assert.doesNotMatch(writes[0], /private/);
	});
	it("separates requested Chat TTL and marker counts from observed writes", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("model");
		run.route("model", "openai");
		run.chatCacheRequest({
			messages: [{ content: "private", cache_control: { type: "ephemeral" } }, { content: "private" }],
			prompt_cache_options: { mode: "implicit", ttl: "1h", raw: "private" },
		});
		run.begin("initial");
		run.headers(200, new Headers())!.observe(
			JSON.stringify({
				usage: {
					prompt_tokens: 100,
					prompt_tokens_details: {
						cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 0 },
					},
				},
			})
		);
		history.add(run.finish());
		const text = report.requestLines(history.snapshot()).join("\n");
		assert.match(text, /Message cache markers sent: 1.*Requested cache TTL 1h.*Reported writes \(5m \/ 1h\) 20 \/ 0/);
		assert.doesNotMatch(text, /Cache read share/);
		await select(0);
		assert.doesNotMatch(writes[0], /private/);
		const other = new RequestRun("other");
		other.chatCacheRequest({ messages: [null, {}], prompt_cache_options: { ttl: "private" } });
		const summary = other.finish();
		assert.equal(summary.chatCacheMarkers, 0);
		assert.equal(summary.requestedCacheTtl, undefined);
	});
	it("distinguishes zero from absent Chat cache counts and does not infer TTL", () => {
		const { report } = setup();
		const line = (details: unknown) => {
			const run = new RequestRun("model");
			run.route("model", "openai");
			run.begin("initial");
			run
				.headers(200, new Headers())!
				.observe(JSON.stringify({ usage: { prompt_tokens: 10, prompt_tokens_details: details } }));
			return report.requestLines({ recent: [run.finish()], failures: [] }).join("\n");
		};
		assert.match(line({ cached_tokens: 0 }), /Prompt cache read 0 \/ written \?/);
		assert.doesNotMatch(line({ cached_tokens: 0 }), /Reported writes|Requested cache TTL/);
		assert.doesNotMatch(line({}), /Prompt cache read/);
	});
	it("distinguishes a missing local comparison from zero or unknown server cache reads", () => {
		const { report } = setup();
		function line(comparison: "no_baseline" | "no_session" | "overlap" | "unavailable", read?: number) {
			const run = new RequestRun("claude-example");
			run.route("claude-example", "anthropic");
			run.begin("initial");
			const wire = run.headers(200, new Headers())!;
			const usage = { cache_read_input_tokens: read, cache_creation_input_tokens: 12 };
			wire.observe(JSON.stringify({ type: "message_start", message: { usage } }));
			wire.observe(JSON.stringify({ type: "message_stop" }));
			run.promptCache({ comparison, read: cacheRead(read) });
			return report.requestLines({ recent: [run.finish()], failures: [] }).join("\n");
		}
		assert.match(
			line("no_baseline", 6045),
			/Prompt cache read 6045 \/ written 12.*No earlier request available for comparison in this chat.*may have reused cached input from another chat/
		);
		assert.match(line("no_session", 123), /read 123 .*No session ID available to compare request prefixes/);
		assert.match(line("no_baseline"), /read \? \/ written 12/);
		for (const detail of [
			line("no_baseline", 0),
			line("no_baseline"),
			line("no_session", 123),
			line("overlap", 123),
			line("unavailable", 123),
		])
			assert.doesNotMatch(detail, /another chat|why the cache was missed/);
	});
	it("copies only the observed Messages header and metadata presence and cache marker locations", async () => {
		const { history, select, writes } = setup();
		const run = new RequestRun("claude-example");
		run.route("claude-example", "anthropic");
		const marker = { type: "ephemeral" } as const;
		const request = describeCacheRequest(
			{
				model: "claude-example",
				metadata: { user_id: "private user" },
				system: [{ type: "text", text: "private instructions", cache_control: marker }],
				messages: [{ role: "user", content: [{ type: "text", text: "private prompt", cache_control: marker }] }],
			},
			false
		);
		run.cacheRequest(request);
		run.begin("initial");
		run.headers(400, new Headers());
		history.add(run.finish(new Error("private error")));
		Object.assign(request, { sessionId: "private id" });
		await select(0);
		assert.deepEqual(JSON.parse(writes[0]).request.cacheRequest, {
			sessionIdHeader: "absent",
			metadataUserId: "present",
			breakpoints: ["system", "user"],
		});
		assert.doesNotMatch(writes[0], /private/);
		Object.assign(request, { breakpoints: ["private content"] });
		await select(0);
		assert.doesNotMatch(writes[1], /private|cacheRequest/);
	});
	it("reports zero reads without guessing a cache miss cause or exposing request data", async () => {
		const { history, report, select, writes } = setup();
		const run = new RequestRun("claude");
		run.route("claude", "anthropic");
		run.requestedCacheTtl("1h");
		run.begin("initial");
		const wire = run.headers(200, new Headers())!;
		wire.observe(
			JSON.stringify({
				type: "message_start",
				message: {
					usage: {
						input_tokens: 10,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 40,
						cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 0 },
					},
				},
			})
		);
		wire.observe(JSON.stringify({ type: "message_stop" }));
		const observation = {
			read: "zero",
			comparison: "compared",
			history: "appended",
			toolsChanged: false,
			systemChanged: false,
			settingsChanged: false,
			gapMs: 1000,
			previousRequestedTtl: "5m",
			pastRequestedTtl: false,
		} as const;
		history.add(run.finish());
		run.promptCache(observation);
		const line = () => report.requestLines(history.snapshot()).join("\n");
		assert.match(line(), /Prompt cache read 0 \/ written 40.*Only new messages appended.*why the cache was missed/);
		assert.match(line(), /Requested cache TTL 1h.*Reported writes \(5m \/ 1h\) 40 \/ 0.*Previous requested TTL 5m/);
		await select(0);
		assert.equal(JSON.parse(writes[0]).request.requestedCacheTtl, "1h");
		assert.deepEqual(JSON.parse(writes[0]).request.promptCache, observation);
		run.promptCache({ ...observation, gapMs: 301000, pastRequestedTtl: true, toolsChanged: true });
		assert.match(line(), /Tool definitions changed.*301s.*may have expired/);
		assert.doesNotMatch(line(), /why the cache was missed/);
		run.promptCache({ ...observation, read: "unknown", gapMs: 301000, pastRequestedTtl: true });
		assert.doesNotMatch(line(), /may have expired|why the cache was missed/);
	});
	it("shows a long gap without assuming a cache lifetime for other Messages models", () => {
		const { history, report } = setup();
		const run = new RequestRun("glm-5.4");
		run.route("glm-5.4", "anthropic");
		run.begin("initial");
		const wire = run.headers(200, new Headers())!;
		wire.observe(JSON.stringify({ type: "message_start", message: { usage: { cache_read_input_tokens: 0 } } }));
		wire.observe(JSON.stringify({ type: "message_stop" }));
		run.promptCache({
			comparison: "compared",
			read: "zero",
			history: "unchanged",
			toolsChanged: false,
			systemChanged: false,
			settingsChanged: false,
			gapMs: 480000,
		});
		history.add(run.finish());
		const line = report.requestLines(history.snapshot()).join("\n");
		assert.match(line, /Prompt cache read 0 \/ written \?.*480s.*why the cache was missed/);
		assert.doesNotMatch(line, /may have expired/);
	});
	it("distinguishes a provider stream error from a model returning the wrong simulated tool", () => {
		const run = new RequestRun("model", "tool_test");
		run.route("model", "vertex");
		run.begin("tool_call");
		run.headers(200, new Headers())!.observe(JSON.stringify({ error: { message: "private" } }));
		const report = run.finish(Object.assign(new Error(), { name: "ToolProbeError", failure: "call" }));
		assert.equal(report.errorCode, "PROVIDER_ERROR");
	});
	it("combines the saved and recent failures by request id and clears the local copies", () => {
		const history = new RequestHistory();
		const current = failure();
		history.add(current);
		const saved = Array.from({ length: 10 }, () => ({ ...failure(), startedAt: "2026-01-01T00:00:00.000Z" }));
		current.startedAt = "2026-01-02T00:00:00.000Z";
		const merged = history.snapshot([...saved, { ...current }]);
		assert.deepEqual(merged.failures, [current, ...saved.slice(0, 9)]);
		assert.deepEqual(merged.recent, [current]);
		history.clear();
		assert.deepEqual(history.snapshot(), { failures: [], recent: [] });
	});
	it("lets the user copy the incomplete reply and identifies a generation limit", async () => {
		const { alert, notices, writes } = setup();
		const run = new RequestRun("model");
		run.route("model", "vertex");
		run.begin("initial");
		run.headers(200, new Headers())!.observe(JSON.stringify({ candidates: [{ finishReason: "MAX_TOKENS" }] }));
		run.incomplete();
		const item = run.finish();
		assert.equal(item.outcome, "incomplete");
		assert.equal(await alert(item, "Copy Diagnostic Report"), true);
		assert.match(notices[0], /output limit/);
		assert.equal(JSON.parse(writes[0]).request.id, item.id);
	});
	it("groups both tool probe steps without counting a retry or a real tool handoff", () => {
		const { report } = setup();
		const run = new RequestRun("model", "tool_test");
		run.route("model", "vertex");
		run.begin("tool_call");
		run.headers(200, new Headers());
		run.begin("tool_result");
		run.headers(429, new Headers());
		const result = run.finish(Object.assign(new Error(), { name: "HttpError" }));
		const label = report.requestLines({ recent: [result], failures: [] }).join("\n");
		assert.match(label, /Test Tool Calling/);
		assert.match(label, /Returning the tool result · HTTP 429/);
		assert.doesNotMatch(label, /Tools submitted: [0-9]/);
		assert.equal(result.usage.all.requests, 2);
		assert.equal(result.usage.retries.requests, 0);
	});
	it("retains the last ten failures independently of fifty recent requests and ignores cancellations", () => {
		const history = new RequestHistory();
		const failed = Array.from({ length: 11 }, failure);
		failed.forEach((item) => history.add(item));
		for (let i = 0; i < 52; i++) history.add(new RequestRun("other").finish());
		history.add(new RequestRun("cancel").finish(undefined, true));
		const { recent, failures } = history.snapshot();
		assert.equal(recent.length, 50);
		assert.equal(recent[0].outcome, "cancelled");
		assert.deepEqual(failures, failed.slice(1).reverse());
		assert.ok(recent.every((r) => !failures.includes(r)));
		assert.equal(new RequestHistory().snapshot().recent.length, 0);
	});
	it("copies only the selected record with bounded trace and structure fields", async () => {
		const { history, writes, report, select } = setup();
		await select(0);
		assert.equal(writes.length, 0);
		const bad = failure();
		history.add(bad);
		history.add(new RequestRun("successful-model").finish());
		assert.equal(await select(-1), 2);
		assert.equal(writes.length, 0);
		assert.equal(await select(0), 2);
		const copy = JSON.parse(writes[0]);
		assert.equal(copy.extensionVersion, "0.7.2");
		assert.equal(copy.request.id, bad.id);
		assert.equal(copy.request.errorCode, "GEMINI_SIGNATURE_ON_OTHER_PART");
		assert.match(copy.request.attempts[0].trace, /^traceresponse=00-/);
		assert.doesNotMatch(writes[0], /do-not-copy|successful-model|example.invalid/);
		const text = report.requestLines(history.snapshot()).join("\n");
		assert.match(text, /GEMINI_SIGNATURE_ON_OTHER_PART/);
		assert.doesNotMatch(text, /do-not-copy/);
	});
	it("prompts only for relevant failures and can copy the exact error after subsequent requests", async () => {
		const { history, alert, writes, notices } = setup();
		const bad = failure();
		history.add(new RequestRun("unrelated").finish());
		assert.equal(await alert(bad), true);
		assert.equal(writes.length, 0);
		await alert(bad, "Copy Diagnostic Report");
		assert.equal(JSON.parse(writes[0]).request.id, bad.id);
		await alert(bad, "Show Diagnostics");
		assert.ok(notices.includes("genstudio.showDiagnostics"));
		assert.equal(await alert(new RequestRun("other").finish(new Error())), false);
		const uncertain = new RequestRun("other");
		uncertain.delivery.toolsAttempted = 1;
		uncertain.delivery.uncertain = true;
		await alert(uncertain.finish(new Error()));
		assert.match(notices.at(-1)!, /Check which tools ran/);
	});
	it("separates historical signature failures, invalid data, provider rejections and output limits", () => {
		const history = new RequestRun("gemini").finish(
			Object.assign(new Error(), { name: "GeminiHistorySignatureError" })
		);
		assert.equal(history.errorCode, "GEMINI_HISTORY_SIGNATURE_MISSING");
		assert.equal(history.attempts.length, 0);
		for (const [type, expected] of [
			["response.incomplete", "OUTPUT_LIMIT"],
			["response.failed", "PROVIDER_ERROR"],
			["response.cancelled", "STREAM_INCOMPLETE"],
		]) {
			const run = new RequestRun("model");
			run.route("model", "responses");
			run.begin("initial");
			const stream = run.headers(200, new Headers())!;
			stream.observe(
				JSON.stringify({
					type,
					response: type === "response.incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {},
				})
			);
			assert.equal(run.finish(new Error()).errorCode, expected);
		}
	});
	it("caps per-request details without losing aggregate usage or unknown counts", () => {
		const run = new RequestRun("model");
		run.route("model", "openai");
		for (let i = 0; i < 35; i++) {
			run.begin(i === 0 ? "initial" : "transport_retry");
			run.headers(200, new Headers())!.observe('{"usage":{"prompt_tokens":42}}');
			run.failedAttempt(new Error("raw"));
		}
		const record = run.finish(new Error());
		assert.equal(record.omittedAttempts, 3);
		assert.equal(record.attempts.length, 32);
		assert.equal(record.attempts[0].attempt, 4);
		assert.equal(record.usage.all.inputTokens, 35 * 42);
		assert.equal(record.usage.failed.missingOutput, 35);
		assert.equal(record.usage.retries.requests, 34);
		assert.doesNotMatch(JSON.stringify(record), /raw/);
	});
});
