import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { DiagnosticArchive } from "./diagnosticArchive";
import { RequestRun, type RequestSummary } from "./requestDiagnostics";

function failure(startedAt = Date.now()): RequestSummary {
	const record = new RequestRun("model-a").finish(new Error("private message"));
	record.startedAt = new Date(startedAt).toISOString();
	return record;
}

describe("Local diagnostic archive", () => {
	let root: string, directory: string, file: string;
	let stores: number;
	const keys = new Map<string, string>();
	const warnings: unknown[][] = [];
	const secrets = {
		get: async (name: string) => keys.get(name),
		store: async (name: string, value: string) => {
			stores++;
			keys.set(name, value);
		},
	};
	const warn = (...args: unknown[]) => warnings.push(args);
	const open = () => new DiagnosticArchive(root, secrets, warn);

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "genstudio-diagnostics-"));
		directory = join(root, "diagnostics");
		file = join(directory, "failures-v1.bin");
		keys.clear();
		stores = 0;
		warnings.length = 0;
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("restores only known title purposes after reload without saving generated text", async () => {
		const archive = open();
		for (const purpose of ["title-initial", "title-refinement"] as const) {
			const run = new RequestRun("qwen4-max");
			run.title(purpose);
			run.thinking({ effective: "disabled", source: "title" });
			const failed = run.finish(new Error("private title"));
			await archive.add(failed);
			const saved = (await open().load()).find((r) => r.id === failed.id);
			assert.ok(saved);
			assert.equal(saved.purpose, purpose);
			assert.deepEqual(saved.thinking, { effective: "disabled", source: "title" });
		}
		const untrusted = failure();
		Object.assign(untrusted, { purpose: "private title" });
		await archive.add(untrusted);
		const records = await open().load();
		assert.equal(records.length, 3);
		assert.doesNotMatch(JSON.stringify(records), /private/);
	});

	it("restores the title request limit separately from Copilot's original budget", async () => {
		const run = new RequestRun("kimi-k3.1-pro");
		run.title("title-initial");
		run.context([], 98304, 32768, 32);
		run.titleOutputLimit(256);
		await open().add(run.finish(new Error("private title")));
		const [restored] = await open().load();
		assert.equal(restored.context?.hostMaxTokens, 32);
		assert.equal(restored.context?.titleMaxTokens, 256);
		assert.doesNotMatch(JSON.stringify(restored), /private/);
	});

	it("isolates encrypted Messages comparisons across windows from the failure archive", async () => {
		const now = Date.now() - 4000;
		const sample = (n: number, scope = "a") => ({
			start: now + n,
			end: now + n + 10,
			scopeKey: "v3:" + scope.repeat(64),
			read: "zero" as const,
			body: { model: "claude", messages: [{ role: "user" as const, content: "private text" }] },
		});
		const first = open(),
			second = open();
		assert.equal((await first.prefixes(sample(0)))?.comparison, "no_baseline");
		assert.equal((await second.prefixes(sample(1000)))?.comparison, "compared");
		assert.equal((await second.prefixes(sample(1100, "b")))?.comparison, "no_baseline");
		assert.deepEqual(await first.load(), []);
		const path = join(directory, "claude-prefixes-v1.bin");
		assert.doesNotMatch((await readFile(path)).toString(), /private text|v3:|claude/);
		const record = failure();
		await first.add(record);
		assert.equal(stores, 2);
		await writeFile(path, "corrupt");
		assert.equal(await second.prefixes(sample(2000)), undefined);
		assert.equal((await first.load())[0].id, record.id);
		assert.equal((await readFile(path)).toString(), "corrupt");
		await second.clearPrefixes();
		assert.equal((await first.load())[0].id, record.id);
		assert.equal((await second.prefixes(sample(2100)))?.comparison, "no_baseline");
		await first.clear();
		assert.equal((await second.prefixes(sample(2200)))?.comparison, "no_baseline");
		assert.deepEqual(await first.load(), []);
	});
	it("preserves probe timeout evidence across windows without copying error text or SSE data", async () => {
		const run = new RequestRun("model", "connection_test");
		run.route("model", "vertex");
		run.begin("connection_test");
		const stream = run.headers(200, new Headers({ "x-request-id": "a".repeat(32) }))!;
		stream.observe('{"candidates":[{"content":{"parts":[{"text":"private fragment"}]}}]}');
		stream.observe('{"usageMetadata":{"promptTokenCount":20}}');
		stream.readFailed();
		const failed = run.finish(
			Object.assign(new Error("private error"), { name: "RequestTimeoutError", timeoutMs: 30_000 })
		);
		const [attempt] = failed.attempts;
		assert.deepEqual(attempt.timeout, { phase: "streaming", limitMs: 30_000 });
		assert.ok(attempt.stream!.lastEventMs! >= attempt.stream!.firstEventMs!);
		const expected = JSON.parse(JSON.stringify(failed));
		Object.assign(attempt.timeout!, { raw: "private data", phase: "private" });
		await open().add(failed);
		const [restored] = await open().load();
		assert.deepEqual(restored, expected);
		assert.doesNotMatch(JSON.stringify(restored), /private/);
	});

	it("persists safe retry decisions, final outcome and trace IDs without provider error text", async () => {
		const run = new RequestRun("model");
		const error = Object.assign(new Error("private error"), { name: "RateLimitError" });
		run.begin("initial");
		run.headers(429, new Headers({ "x-request-id": "a".repeat(32) }));
		run.failedAttempt(error);
		run.transportDecision({ reason: "rate_limit", action: "retry", delayMs: 650, source: "backoff" });
		run.begin("transport_retry");
		run.headers(429, new Headers({ "x-request-id": "b".repeat(32) }));
		run.failedAttempt(error);
		run.transportDecision({ reason: "rate_limit", action: "exhausted" });
		const failed = run.finish(error);
		const expected = JSON.parse(JSON.stringify(failed));
		Object.assign(failed.attempts[0].transportDecision!, { raw: "private header" });
		Object.assign(failed.attempts[1].transportDecision!, { source: "private source", delayMs: "private" });
		await open().add(failed);
		const [restored] = await open().load();
		assert.equal(restored.outcome, "failed");
		assert.equal(restored.attempts[1].transportDecision?.action, "exhausted");
		assert.deepEqual(restored, expected);
	});
	it("archives numeric limits and marker flags only for failed compaction requests", async () => {
		const run = new RequestRun("model");
		run.context(
			[
				{
					role: 1,
					content: [
						{
							value:
								"Please create a detailed summary of the conversation so far. The history is being compacted private, respond only with the summary text.",
						},
					],
				},
			],
			32000,
			8000,
			1024
		);
		const r = run.finish(new Error("private"));
		Object.assign(r.context!, {
			raw: "private",
			hostMaxTokens: "private",
			titleMaxTokens: -1,
			compactedHistory: "private",
		});
		await open().add(r);
		const [restored] = await open().load();
		assert.deepEqual(restored.context, { maxInputTokens: 32000, maxOutputTokens: 8000, summaryRequest: true });
		assert.doesNotMatch(JSON.stringify(restored), /private/);
	});
	it("retains requested TTL and reported write counts for interrupted Messages streams after restart", async () => {
		const run = new RequestRun("claude-example");
		run.route("claude-example", "anthropic");
		run.requestedCacheTtl("1h");
		const cacheRequest = {
			sessionIdHeader: "present",
			metadataUserId: "absent",
			breakpoints: ["tools", "system", "user", "user"],
		} satisfies NonNullable<RequestSummary["cacheRequest"]>;
		const untrusted = { ...cacheRequest, sessionId: "private" };
		run.cacheRequest(untrusted);
		run.begin("initial");
		const usage = {
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 17,
			cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 5 },
		};
		run.headers(200, new Headers())!.observe(JSON.stringify({ type: "message_start", message: { usage } }));
		run.incomplete();
		await open().add(run.finish());
		const [restored] = await open().load();
		assert.equal(restored.requestedCacheTtl, "1h");
		assert.deepEqual(restored.cacheRequest, cacheRequest);
		assert.deepEqual(restored.attempts[0].stream?.usage, {
			cachedTokens: 0,
			cacheWriteTokens: 17,
			cacheWrite5mTokens: 12,
			cacheWrite1hTokens: 5,
		});
	});
	it("preserves Chat reasoning and TTL counters for interrupted streams after restart", async () => {
		const run = new RequestRun("model");
		run.route("model", "openai");
		run.chatCacheRequest({ messages: [{ cache_control: { type: "ephemeral" } }], prompt_cache_options: { ttl: "5m" } });
		run.begin("initial");
		run.headers(200, new Headers())!.observe(
			JSON.stringify({
				usage: {
					prompt_tokens: 100,
					completion_tokens: 10,
					completion_tokens_details: { reasoning_tokens: 0 },
					prompt_tokens_details: {
						cached_tokens: 20,
						cache_creation_input_tokens: 30,
						cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 0 },
					},
				},
			})
		);
		run.incomplete();
		await open().add(run.finish());
		const [restored] = await open().load();
		assert.equal(restored.chatCacheMarkers, 1);
		assert.equal(restored.requestedCacheTtl, "5m");
		assert.deepEqual(restored.attempts[0].stream?.usage, {
			inputTokens: 100,
			outputTokens: 10,
			reasoningTokens: 0,
			cachedTokens: 20,
			cacheWriteTokens: 30,
			cacheWrite5mTokens: 30,
			cacheWrite1hTokens: 0,
		});
	});
	it("retains the count of Messages turns excluded from replay after restart", async () => {
		const record = failure();
		record.protocol = "anthropic";
		record.replay = {
			coverage: "partial",
			identified: true,
			ordinary: { eligible: 2, included: 1 },
			tools: { eligible: 1, included: 1 },
			empty: 3,
		};
		await open().add(record);
		assert.deepEqual((await open().load())[0].replay, record.replay);
	});
	it("restores only redacted fields and the original versions after restart, entirely offline", async () => {
		const run = new RequestRun("model-a", "tool_test");
		run.route("model-a", "vertex");
		run.thinking({ effective: "disabled", source: "genstudio", scope: "workspaceFolder", pattern: "model-*" });
		run.begin("tool_call");
		const trace = "a".repeat(32);
		const stream = run.headers(200, new Headers({ "x-request-id": trace, authorization: "private" }))!;
		const parts = [
			{ text: "private text", thoughtSignature: "private signature" },
			{ functionCall: { name: "private function", args: { user: "private input" } } },
		];
		stream.observe(
			JSON.stringify({
				candidates: [{ content: { parts }, finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 1 },
			})
		);
		run.parsedGemini(parts.map((part) => ({ part })));
		run.decision("no_budget");
		const record = run.finish(Object.assign(new Error("private message"), { name: "GeminiSignatureError" }));
		record.extensionVersion = "0.7.2";
		record.vscodeVersion = "1.151.0";
		record.replay = {
			coverage: "partial",
			identified: true,
			ordinary: { eligible: 4, included: 1 },
			tools: { eligible: 1, included: 1 },
			omittedEmptySignatures: 1,
			skippedRejectedSignatures: 2,
		};
		const expected = JSON.parse(JSON.stringify(record));
		Object.assign(record, { prompt: "private prompt", headers: { authorization: "private key" } });
		Object.assign(record.attempts[0], { model: "private attempt", error: "private error" });
		Object.assign(record.attempts[0].stream!.parts[0], { text: "private text" });
		Object.assign(record.delivery, { body: "private body" });
		Object.assign(record.thinking!, { settings: "private settings" });
		Object.assign(record.replay, { rejectedSignatures: ["private signature"] });
		Object.assign(record.replay.tools, { session: "private session" });
		Object.assign(record.usage.failed, { id: "private id" });

		const fetch = globalThis.fetch;
		let calls = 0;
		globalThis.fetch = async () => {
			calls++;
			throw new Error();
		};
		try {
			const write = open().add(record);
			record.model = "modified-after-queueing";
			await write;
			const result = await open().load();
			assert.deepEqual(result, [expected]);
			assert.doesNotMatch(JSON.stringify(result), /private/);
			assert.equal(calls, 0);
		} finally {
			globalThis.fetch = fetch;
		}
		assert.deepEqual(warnings, []);
		assert.deepEqual(await readdir(directory), ["failures-v1.bin"]);
		const encrypted = await readFile(file);
		const [[name, key]] = keys;
		assert.match(name, /^genstudio\.diagnostics\./);
		assert.equal(Buffer.from(key, "base64").length, 32);
		for (const text of ["private", "model-a", trace, record.id, key]) assert.ok(!encrypted.includes(text));
	});

	it("keeps the ten newest distinct failures and incomplete requests regardless of completion order", async () => {
		const archive = open();
		await archive.add(new RequestRun("success").finish());
		await archive.add(new RequestRun("cancelled").finish(undefined, true));
		assert.deepEqual(await archive.load(), []);
		assert.equal(keys.size, 0);
		const now = Date.now();
		const failures = Array.from({ length: 12 }, (_, i) => failure(now - i * 1000));
		failures[0].outcome = "incomplete";
		for (const r of failures) await archive.add(r);
		await archive.add(failures[3]);
		await archive.add({ ...failures[2], startedAt: failures[11].startedAt });
		const result = await open().load();
		assert.deepEqual(
			result.map((r) => r.id),
			failures.slice(0, 10).map((r) => r.id)
		);
		assert.equal(result[0].outcome, "incomplete");
	});

	it("prunes at seven days on load and never restores expired records after the clock moves back", async () => {
		const time = Date.now;
		const start = time();
		const week = 7 * 24 * 60 * 60 * 1000;
		try {
			Date.now = () => start;
			await open().add(failure(start - week));
			assert.equal(keys.size, 0);
			await open().add(failure(start));
			Date.now = () => start + week - 1;
			assert.equal((await open().load()).length, 1);
			Date.now = () => start + week;
			assert.deepEqual(await open().load(), []);
			assert.deepEqual(await readdir(directory), []);
			Date.now = () => start;
			assert.deepEqual(await open().load(), []);
		} finally {
			Date.now = time;
		}
	});

	it("merges concurrent first writes under one key and observes another window's clear", async () => {
		const a = open(),
			b = open();
		const items = Array.from({ length: 8 }, () => failure());
		await Promise.all(items.map((r, i) => (i % 2 ? a : b).add(r)));
		assert.equal(stores, 1);
		assert.deepEqual(new Set((await b.load()).map((r) => r.id)), new Set(items.map((r) => r.id)));
		await a.clear();
		assert.deepEqual(await b.load(), []);
		const after = failure();
		void b.add(after);
		await b.flush();
		assert.deepEqual(
			(await a.load()).map((r) => r.id),
			[after.id]
		);
		assert.deepEqual(warnings, []);
	});

	it("orders a clear after pending writes and removes only archive files, even without key access", async () => {
		const unrelated = join(root, "thinking-replay-v3.jsonl");
		await writeFile(unrelated, "unrelated");
		const archive = open();
		await Promise.all([archive.add(failure()), archive.clear()]);
		assert.deepEqual(await readdir(directory), []);
		await archive.add(failure());
		await writeFile(file + ".tmp", "abandoned");
		const locked = new DiagnosticArchive(
			root,
			{
				...secrets,
				get: async () => {
					throw new Error("private keychain failure");
				},
			},
			warn
		);
		assert.deepEqual(await locked.load(), []);
		await locked.add(failure());
		assert.deepEqual(warnings, [[]]);
		await locked.clear();
		assert.deepEqual(await readdir(directory), []);
		assert.equal(await readFile(unrelated, "utf8"), "unrelated");
	});

	it("fails closed on corruption, plaintext replacement or lost keys without overwriting existing data", async () => {
		await open().add(failure());
		const bytes = await readFile(file);
		const tampered = Buffer.from(bytes);
		tampered[tampered.length - 1] ^= 1;
		for (const data of [tampered, Buffer.from(JSON.stringify([failure()])), Buffer.alloc(0), bytes]) {
			if (data === bytes) keys.clear();
			await writeFile(file, data);
			const archive = open();
			assert.deepEqual(await archive.load(), []);
			await archive.add(failure());
			assert.deepEqual(await readFile(file), data);
		}
		assert.equal(stores, 1);
		assert.deepEqual(warnings, [[], [], [], []]);
	});

	it("isolates profiles and rejects copied ciphertext", async () => {
		const other = join(root, "other");
		const second = new DiagnosticArchive(other, secrets, warn);
		await Promise.all([open().add(failure()), second.add(failure())]);
		assert.equal(new Set(keys.values()).size, 2);
		await writeFile(join(other, "diagnostics", "failures-v1.bin"), await readFile(file));
		assert.deepEqual(await second.load(), []);
		assert.equal((await open().load()).length, 1);
		assert.deepEqual(warnings, [[]]);
	});

	it("keeps storage failures out of chat and reports explicit clear failures without local paths", async () => {
		await writeFile(directory, "unrelated");
		const archive = open();
		await archive.add(failure());
		assert.deepEqual(await archive.load(), []);
		assert.deepEqual(warnings, [[]]);
		await assert.rejects(archive.clear(), { message: "Unable to clear diagnostic archive." });
		assert.equal(await readFile(directory, "utf8"), "unrelated");
	});
});
