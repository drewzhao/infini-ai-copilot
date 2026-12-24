import type { TransportDecision } from "./requestDiagnostics";
import type { RetryConfig } from "./types";

export const DEFAULT_ATTEMPTS = 3;
export const INITIAL_DELAY_MS = 1000;
const MAX_DELAY_MS = 10_000;
const RETRYABLE = [408, 429, 500, 502, 503, 504];

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Inspect only the error envelope. Echoed input, parameter names and metadata
// can contain words like "insufficient_quota" unrelated to the failure.
function errorDetail(body: string) {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return { message: body };
	}
	if (!record(parsed)) return { message: typeof parsed === "string" ? parsed : "" };
	const error = record(parsed.error) ? parsed.error : parsed;
	const message = [error.message, parsed.message, parsed.error].find((v) => typeof v === "string") ?? "";
	return { code: error.code ?? parsed.code, type: error.type ?? parsed.type, message };
}

function normalized(value: unknown): string {
	if (typeof value !== "string") return "";
	return value
		.trim()
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.replace(/[\s_-]+/g, " ");
}

function billingFailure(text: string): boolean {
	return (
		/\binsufficient (?:balance|credits?|funds)\b|余额不足|欠费/.test(text) ||
		/\bcredit balance (?:is )?too low\b|\bbilling hard limit reached\b/.test(text) ||
		/\b(?:balance|credits?) (?:exhausted|depleted)\b|\bout of (?:credits?|budget)\b/.test(text)
	);
}

function temporaryLimit(text: string): boolean {
	return (
		/\b(?:resets? (?:in|at|after)|try again in|retry in)\b/.test(text) ||
		/\b(?:per (?:min(?:ute)?|sec(?:ond)?|hour|day)|rpm|tpm|rps|rate ?limit(?:ed)?)\b/.test(text) ||
		/每(?:秒|分钟|小时|天)|(?:秒|分钟?|小时|天)\s*后(?:重试|重置)/.test(text)
	);
}

// A provider can report a short-lived usage limit as "quota exceeded".
// Reset wording qualifies that limit, but never overrides a specific billing
// or rate-limit code. Only response headers control the server-requested delay.
export function exhaustedQuota(status: number, body: string): boolean {
	if (status === 402) return true;
	if (status !== 429) return false;
	const detail = errorDetail(body);
	const codes = [normalized(detail.code), normalized(detail.type)];
	for (const code of codes) {
		if (code === "insufficient quota" || billingFailure(code)) return true;
		if (/^(?:rate limit(?:ed| exceeded| reached| error)?|too many requests)$/.test(code)) return false;
	}
	const message = normalized(detail.message);
	if (billingFailure(message)) return true;
	if (temporaryLimit(message)) return false;
	const usageLimit = /\b(?:quota|usage limit) (?:exceeded|exhausted|reached|depleted)\b/;
	return (
		codes.some((code) => usageLimit.test(code)) ||
		usageLimit.test(message) ||
		/\binsufficient quota\b|\bexceeded (?:your |the )?(?:current )?quota\b|(?:配额|额度)(?:已)?(?:用尽|耗尽|不足)/.test(
			message
		)
	);
}

export type WaitSource = "retry-after" | "retry-after-ms";

function numeric(value: string, multiplier: number) {
	if (!/^\d+(?:\.\d+)?$/.test(value)) return;
	const ms = Math.ceil(Number(value) * multiplier);
	if (ms > 0) return Math.min(ms, Number.MAX_SAFE_INTEGER);
}

export function retryHint(headers: Headers, now = Date.now()): { ms: number; source: WaitSource } | undefined {
	const ms = numeric(headers.get("retry-after-ms")?.trim() ?? "", 1);
	if (ms) return { ms, source: "retry-after-ms" };
	const text = headers.get("retry-after")?.trim() ?? "";
	// Date.parse also accepts negative numbers and incomplete dates.
	const wait = numeric(text, 1000) ?? (/^[a-z]{3,9}[, ]/i.test(text) ? Date.parse(text) - now : NaN);
	if (Number.isFinite(wait) && wait > 0) return { ms: wait, source: "retry-after" };
}

export function attemptLimit(config: RetryConfig): number {
	if (config.enabled === false) return 1;
	const value = config.max_attempts ?? DEFAULT_ATTEMPTS;
	return Number.isSafeInteger(value) ? Math.max(1, value) : DEFAULT_ATTEMPTS;
}

export function transportPolicy(
	error: { status?: number; quota?: boolean; retryAfterMs?: number; retrySource?: WaitSource },
	config: RetryConfig,
	attempt: number,
	random = Math.random
): TransportDecision {
	const { status, retryAfterMs } = error;
	const reason = error.quota ? "quota" : status === 429 ? "rate_limit" : status === undefined ? "network" : "http";
	const hint: { delayMs: number; source: WaitSource } | undefined =
		retryAfterMs && retryAfterMs > 0
			? { delayMs: retryAfterMs, source: error.retrySource ?? "retry-after" }
			: undefined;
	if (error.quota || (status !== undefined && !RETRYABLE.includes(status) && !config.status_codes?.includes(status)))
		return { reason, action: "stop" };
	if (config.enabled === false) return { reason, action: "disabled", ...hint };
	if (attempt >= attemptLimit(config)) return { reason, action: "exhausted", ...hint };
	if (hint) {
		return { reason, action: hint.delayMs > MAX_DELAY_MS ? "delay_too_long" : "retry", ...hint };
	}
	const configured = config.interval_ms;
	const base = configured && Number.isFinite(configured) && configured > 0 ? configured : INITIAL_DELAY_MS;
	// Preserve the scale of a longer user-configured interval.
	const ceiling = Math.min(2_147_483_647, Math.max(base, MAX_DELAY_MS));
	const exponential = Math.min(ceiling, base * 2 ** (attempt - 1));
	const delayMs = Math.max(1, Math.min(ceiling, Math.round(exponential * (0.9 + 0.2 * random()))));
	return { reason, action: "retry", source: "backoff", delayMs };
}
