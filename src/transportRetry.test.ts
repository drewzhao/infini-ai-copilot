import assert from "assert/strict";
import { BridgeRetries, RepeatedBridgeFailure } from "./bridgeRetries";
import { exhaustedQuota, retryHint, transportPolicy } from "./transportRetry";

describe("transport retry decisions", () => {
	const config = { enabled: true, max_attempts: 8, interval_ms: 1000 };
	const at = Date.parse("2026-12-24T01:00:00Z");
	it("honors precise positive hints, dates and the exact ten-second boundary", () => {
		const hint = (seconds: string, ms = "") =>
			retryHint(new Headers({ "Retry-After": seconds, "Retry-After-Ms": ms }), at);
		assert.deepEqual(hint("3", "750"), { ms: 750, source: "retry-after-ms" });
		assert.deepEqual(hint("1.5", "750oops"), { ms: 1500, source: "retry-after" });
		assert.equal(hint("2", "0")?.ms, 2000);
		assert.equal(hint(new Date(at + 5000).toUTCString())?.ms, 5000);
		for (const invalid of [new Date(at - 1000).toUTCString(), "0", "-1", "0xff", "1s", "Infinity", "not-a-date"])
			assert.equal(hint(invalid), undefined);
		const hinted = (ms: number) => transportPolicy({ status: 429, retryAfterMs: ms }, config, 2, () => 0);
		assert.deepEqual(hinted(10000), { action: "retry", reason: "rate_limit", delayMs: 10000, source: "retry-after" });
		assert.equal(hinted(10001).action, "delay_too_long");
		assert.equal(hinted(60_000).action, "delay_too_long");
	});
	it("backs off exponentially with bounded jitter, including network errors", () => {
		const backoff = (attempt: number, r: number) => transportPolicy({}, config, attempt, () => r).delayMs;
		assert.deepEqual(
			[1, 2, 3, 4, 5, 6].map((a) => backoff(a, 0.5)),
			[1000, 2000, 4000, 8000, 10000, 10000]
		);
		assert.equal(backoff(2, 0), 1800);
		assert.equal(backoff(2, 1), 2200);
		assert.equal(backoff(6, 1), 10000);
		assert.equal(transportPolicy({ status: 429 }, { enabled: true }, 3).action, "exhausted");
		assert.equal(transportPolicy({ status: 429 }, { enabled: false }, 1).action, "disabled");
		assert.equal(transportPolicy({ status: 418 }, { ...config, status_codes: [418] }, 1).action, "retry");
		assert.equal(transportPolicy({ status: 429, quota: true }, { ...config, status_codes: [429] }, 1).action, "stop");
	});
	it("distinguishes account depletion from rate quotas and ambiguous 429s", () => {
		for (const s of [
			"insufficient_quota",
			"insufficient balance",
			"quota exceeded",
			"quota_exhausted",
			"余额不足",
			"额度已用尽",
			"out of credits",
		])
			assert.equal(exhaustedQuota(429, s), true, s);
		for (const s of [
			"Too Many Requests",
			"quota exceeded for requests per minute",
			"RESOURCE_EXHAUSTED",
			"quota exceeded: RPM",
			"每分钟请求配额已用尽",
			"rate_limit_exceeded",
			"",
		])
			assert.equal(exhaustedQuota(429, s), false, s);
		assert.equal(exhaustedQuota(402, ""), true);
	});
	it("uses specific provider codes first and ignores unrelated fields in JSON", () => {
		const quota = (body: unknown) => exhaustedQuota(429, JSON.stringify(body));
		assert.equal(quota({ error: { code: "rate_limit_exceeded", message: "Insufficient quota" } }), false);
		assert.equal(quota({ error: { code: 429, type: "rate_limit_error", message: "余额不足" } }), false);
		assert.equal(
			quota({ error: { code: "insufficient_quota", type: "rate_limit_error", message: "Retry in 3s" } }),
			true
		);
		assert.equal(quota({ error: { code: "other", type: "INSUFFICIENT_FUNDS", message: "Rate limit" } }), true);
		assert.equal(quota({ code: "insufficient_balance", message: "Try again in 2 seconds" }), true);
		assert.equal(quota({ error: { code: "InsufficientFunds", type: "rate_limit_error" } }), true);
		assert.equal(quota({ error: { code: "credits_exhausted" } }), true);
		assert.equal(quota({ error: { type: "out_of_credits" } }), true);
		assert.equal(quota({ error: { code: "TooManyRequests", message: "Quota exhausted" } }), false);
		assert.equal(quota({ error: { message: "Request rejected", param: "insufficient_quota" } }), false);
		assert.equal(quota({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded: RPM" } }), false);
		assert.equal(quota({ error: "Insufficient funds" }), true);
		assert.equal(quota({ error: { code: null, type: {}, message: ["insufficient_quota"] } }), false);
		assert.equal(exhaustedQuota(429, '{"message":"Insufficient funds"'), true);
		assert.equal(exhaustedQuota(402, '{"error":{"type":"rate_limit_error"}}'), true);
		assert.equal(exhaustedQuota(503, '{"error":{"code":"insufficient_quota"}}'), false);
	});
	it("recognizes account and usage failures, but a reset can qualify an ambiguous limit", () => {
		for (const s of [
			"usage-limit-exceeded",
			"Usage limit reached",
			"Your credit balance is too low to access the API.",
			"INSUFFICIENT_FUNDS",
			"Insufficient funds. Try again after topping up.",
			"额度已用尽，请充值后重试",
			"quota reached",
		])
			assert.equal(exhaustedQuota(429, s), true, s);
		for (const s of [
			"Quota exceeded, resets in one minute",
			"Usage limit exceeded. Try again in 2s.",
			"Quota exhausted. Please retry in 0.5 seconds.",
			"配额已用尽，请在 30 秒后重试",
			"Hourly usage limit reached. Resets at 13:00 UTC",
		])
			assert.equal(exhaustedQuota(429, s), false, s);
		const body = { error: { code: "quota_exceeded", message: "Try again in 2s" } };
		assert.equal(exhaustedQuota(429, JSON.stringify(body)), false);
	});
});

describe("Copilot BYOK retry guard", () => {
	const session = { "session-id": "chat", Authorization: "Bearer credential" };
	it("requires a session and matches the exact provider, credential, endpoint, body and tools", () => {
		const guard = new BridgeRetries();
		const key = guard.key("a", "/messages", session, "prompt")!;
		assert.ok(key);
		assert.equal(guard.key("a", "/messages", {}, "prompt"), undefined);
		guard.remember(key, "run", 429, false, 1);
		for (const k of [
			guard.key("b", "/messages", session, "prompt"),
			guard.key("a", "/responses", session, "prompt"),
			guard.key("a", "/messages", { ...session, Authorization: "changed" }, "prompt"),
			guard.key("a", "/messages", { ...session, "session-id": "new" }, "prompt"),
			guard.key("a", "/messages", session, "prompt+tool"),
		])
			assert.doesNotThrow(() => guard.check(k!, 2));
		assert.throws(() => guard.check(key, 29999), RepeatedBridgeFailure);
		assert.doesNotThrow(() => guard.check(key, 30001));
	});
	it("forgets five callbacks, cancellations and old records without retaining prompts", () => {
		const guard = new BridgeRetries();
		const key = guard.key("a", "/messages", session, "secret prompt")!;
		assert.doesNotMatch(key, /secret|credential|chat/);
		guard.remember(key, "run", undefined, true, 0);
		for (let i = 0; i < 5; ++i) assert.throws(() => guard.check(key, i + 1), RepeatedBridgeFailure);
		guard.check(key, 10);
		guard.remember(key, "run", 429, false, 0);
		guard.clear();
		guard.check(key, 1);
	});
});
