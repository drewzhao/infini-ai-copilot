import { createHash, createHmac } from "crypto";
import { isPersistentReplayScope } from "../replayIdentity";
import type { DiagnosticArchive } from "../diagnosticArchive";
import { isClaudeModel } from "./promptCaching";
import type { AnthropicRequestBody, CacheControl, PromptCacheTtl } from "./anthropicTypes";

const locations = ["top_level", "tools", "system", "user", "assistant"] as const;
type CacheLocation = (typeof locations)[number];
export interface MessagesCacheRequest {
	sessionIdHeader: "present" | "absent";
	metadataUserId: "present" | "absent";
	breakpoints: CacheLocation[];
}

// Read only the final wire layout. A property inside a tool schema or argument
// named cache_control is not a breakpoint. Keep duplicate locations in order.
export function describeCacheRequest(body: AnthropicRequestBody, hasSessionHeader: boolean): MessagesCacheRequest {
	const breakpoints: CacheLocation[] = [];
	if (body.cache_control) breakpoints.push("top_level");
	for (const tool of body.tools ?? []) if (tool.cache_control) breakpoints.push("tools");
	if (Array.isArray(body.system)) {
		for (const block of body.system) if (block.cache_control) breakpoints.push("system");
	}
	for (const message of body.messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if ("cache_control" in block && block.cache_control) breakpoints.push(message.role);
		}
	}
	return {
		sessionIdHeader: hasSessionHeader ? "present" : "absent",
		metadataUserId: body.metadata?.user_id !== undefined ? "present" : "absent",
		breakpoints,
	};
}

// Rebuild from an allowlist at both the archive and clipboard boundaries.
export function safeCacheRequest(value?: MessagesCacheRequest): MessagesCacheRequest | undefined {
	if (!value) return;
	const { sessionIdHeader, metadataUserId, breakpoints } = value;
	if (
		(sessionIdHeader !== "present" && sessionIdHeader !== "absent") ||
		(metadataUserId !== "present" && metadataUserId !== "absent") ||
		!Array.isArray(breakpoints) ||
		!breakpoints.every((location) => locations.includes(location))
	)
		return;
	return { sessionIdHeader, metadataUserId, breakpoints: [...breakpoints] };
}

/** Only these observations leave the comparison. They do not identify a cache server or prove eviction. */
export type PromptCacheObservation = { read: "hit" | "zero" | "unknown" } & (
	| { comparison: "no_session" | "no_baseline" | "overlap" | "unavailable" }
	| {
			comparison: "compared";
			gapMs: number;
			// Other Messages providers can use different lifetimes or automatic caching.
			previousRequestedTtl?: PromptCacheTtl;
			pastRequestedTtl?: boolean;
			toolsChanged: boolean;
			systemChanged: boolean;
			settingsChanged: boolean;
			history: "unchanged" | "appended" | "changed" | "shortened";
	  }
);

// Keep only the last completed request prefix per session. A previous
// response need not be reproduced here: it was not in the previous input.
export interface PrefixRecord {
	scope: string;
	requestedTtl?: PromptCacheTtl;
	start: number;
	end: number;
	tools: string;
	system: string;
	settings: string;
	history: string;
	length: number;
}

const DAY = 24 * 60 * 60 * 1000;

export function prunePrefixes(items: PrefixRecord[], now: number) {
	return items.filter((item) => now >= item.end && now - item.end < DAY).slice(0, 50);
}

export function cacheRead(tokens?: number): PromptCacheObservation["read"] {
	return tokens === undefined ? "unknown" : tokens > 0 ? "hit" : "zero";
}

export interface PrefixInput {
	scopeKey: string;
	requestedTtl?: PromptCacheTtl;
	body: AnthropicRequestBody;
	start: number;
	end: number;
	read: PromptCacheObservation["read"];
}

// A TTL change is not a tool or system edit. Normalize just the outer marker
// to the original default form so existing comparison records stay usable.
function normalizeTtl<T extends { cache_control?: CacheControl }>(block: T) {
	return block.cache_control?.ttl ? { ...block, cache_control: { type: block.cache_control.type } } : block;
}

/** Called under the profile lock, or with a window-local list for memory-only sessions. */
export function comparePrefix(
	records: PrefixRecord[],
	{ scopeKey, body, start, end, read, requestedTtl }: PrefixInput
): PromptCacheObservation {
	const digest = (section: string, value: unknown) =>
		createHmac("sha256", scopeKey)
			.update("genstudio/cache-check/v1/" + section + "\0")
			.update(JSON.stringify(value ?? null))
			.digest("hex");
	const scope = digest("session", null);
	const previous = records.find((record) => record.scope === scope);
	if (previous && previous.start >= start) return { read, comparison: "overlap" };

	// Sliding cache markers move on every new turn. Ignore only the marker
	// on each block, never an identically named argument in a tool payload.
	// Digest each message once, including long tool results. Keep no plaintext
	// or per-message digests after comparing the previous boundary.
	const history = createHash("sha256").update("genstudio/cache-check/v1/history\0");
	let priorPart: string | undefined;
	for (const [index, { role, content }] of body.messages.entries()) {
		const blocks = Array.isArray(content)
			? content.map((b) => ("cache_control" in b ? { ...b, cache_control: undefined } : b))
			: content;
		history.update(JSON.stringify([role, blocks]));
		if (previous && index + 1 === previous.length && previous.length < body.messages.length) {
			priorPart = digest("history", history.copy().digest("hex"));
		}
	}
	const current: PrefixRecord = {
		scope,
		start,
		end,
		...(isClaudeModel(body.model) && requestedTtl && { requestedTtl }),
		tools: digest("tools", body.tools?.map(normalizeTtl)),
		system: digest("system", Array.isArray(body.system) ? body.system.map(normalizeTtl) : body.system),
		settings: digest("settings", [body.tool_choice, body.thinking, body.output_config]),
		history: digest("history", history.digest("hex")),
		length: body.messages.length,
	};
	if (previous) records.splice(records.indexOf(previous), 1);
	records.unshift(current);
	records.length = Math.min(records.length, 50);
	if (!previous) return { read, comparison: "no_baseline" };
	if (previous.end > start) return { read, comparison: "overlap" };
	const gapMs = start - previous.start;
	const shorter = current.length < previous.length;
	priorPart ??= current.history;
	return {
		read,
		comparison: "compared",
		gapMs,
		// The new selection cannot extend the lifetime of the previous request.
		...(previous.requestedTtl && {
			previousRequestedTtl: previous.requestedTtl,
			pastRequestedTtl: gapMs >= (previous.requestedTtl === "1h" ? 3_600_000 : 300_000),
		}),
		toolsChanged: current.tools !== previous.tools,
		systemChanged: current.system !== previous.system,
		settingsChanged: current.settings !== previous.settings,
		history: shorter
			? "shortened"
			: priorPart !== previous.history
				? "changed"
				: current.length > previous.length
					? "appended"
					: "unchanged",
	};
}

export class MessagesCacheTracker {
	private windowRecords: PrefixRecord[] = [];

	async observe(input: PrefixInput, archive?: Pick<DiagnosticArchive, "prefixes">): Promise<PromptCacheObservation> {
		const { scopeKey, read, end } = input;
		const unavailable: PromptCacheObservation = { read, comparison: "unavailable" };
		try {
			if (!scopeKey.startsWith("memory:")) {
				if (!isPersistentReplayScope(scopeKey)) return { read, comparison: "no_session" };
				if (archive) return (await archive.prefixes(input)) ?? unavailable;
			}
			this.windowRecords = prunePrefixes(this.windowRecords, end);
			return comparePrefix(this.windowRecords, input);
		} catch {
			return unavailable;
		}
	}
}
