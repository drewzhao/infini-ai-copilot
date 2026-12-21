import type { ThinkingReplayPreflight, ThinkingReplayRequestDecision } from "./thinkingReplay";
import type { ResolvedModelPolicy } from "./modelPolicy";

type Delivery = "incomplete" | "blocked" | "sending" | "completed" | "failed" | "cancelled";
type Coverage = "none" | "disabled" | "unknown" | "complete" | "partial" | "conflict" | "missing" | "reset";
interface Counts {
	included: number;
	eligible: number;
}

export interface ReplaySnapshot {
	readonly model: string;
	readonly protocol: "Messages" | "Chat Completions" | "Responses" | "Gemini";
	readonly createdAt: number;
	readonly delivery: Delivery;
	readonly thinking: "on" | "off" | "automatic";
	readonly coverage: Coverage;
	readonly ordinary: Readonly<Counts> | undefined;
	readonly tools: Readonly<Counts>;
	/** Messages only. Count thinking blocks with both text and a signature, independent of turn counts. */
	readonly signedThinkingBlocks?: Readonly<Counts>;
	/** A signed block may carry an empty body. Keep these separate from text replay. */
	readonly signatureOnlyBlocks?: number;
	/** Gemini empty text signatures omitted on retry after a new HTTP 400. */
	readonly omittedEmptySignatures?: number;
	/** Gemini empty text signatures skipped before sending due to a prior rejection in this chat. */
	readonly skippedRejectedSignatures?: number;
	readonly empty: number;
	readonly identified: boolean;
}

export function signatureOmissionCounts(
	snapshot: Pick<ReplaySnapshot, "omittedEmptySignatures" | "skippedRejectedSignatures">
) {
	const count = (value?: number) =>
		value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	return {
		omittedEmptySignatures: count(snapshot.omittedEmptySignatures),
		skippedRejectedSignatures: count(snapshot.skippedRejectedSignatures),
	};
}

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
function present(value: unknown) {
	return typeof value === "string" && value.length > 0;
}

/** Measure the final body, never a preflight lookup count. One turn may contain several calls.
 * Retain no body, call IDs, scopes, endpoints, request options or error strings. */
export function replaySnapshot(
	policy: Pick<ResolvedModelPolicy, "id" | "route" | "profile">,
	preflight: ThinkingReplayPreflight<unknown>,
	decision: ThinkingReplayRequestDecision,
	identified: boolean,
	messages: unknown,
	body?: unknown
): ReplaySnapshot {
	const control = object(object(body).thinking).type;
	const flag = object(body).enable_thinking;
	const anthropic = policy.route.transport === "anthropic";
	const tools = { eligible: 0, included: 0 };
	const ordinary = policy.profile.replayScope === "all-assistant-messages" ? { eligible: 0, included: 0 } : undefined;
	const empty = new Set(preflight.emptyTurnIndexes);
	const blocked = !!decision.failLocalReason;
	const signedThinkingBlocks = anthropic && !blocked ? { eligible: 0, included: 0 } : undefined;
	const visible = Array.isArray(messages) ? messages : [];
	// Messages groups parallel user results after preflight. Assistant turns
	// retain their order, but their absolute message indexes can shift.
	const originalIndexes =
		anthropic && empty.size && preflight.messages.length > visible.length
			? preflight.messages.flatMap((m, i) => (object(m).role === "assistant" ? [i] : []))
			: undefined;
	let assistantIndex = 0;
	let skipped = 0;
	let signatureOnlyBlocks = 0;
	const signed = policy.profile.replayRisk === "anthropic-signed-best-effort";
	for (const [i, value] of visible.entries()) {
		const m = object(value);
		if (m.role !== "assistant") continue;
		const originalIndex = originalIndexes?.[assistantIndex] ?? i;
		assistantIndex++;
		const blocks = Array.isArray(m.content) ? m.content.map(object) : [];
		if (signedThinkingBlocks) {
			for (const block of blocks) {
				if (block.type !== "thinking") continue;
				signedThinkingBlocks.eligible++;
				if (present(block.thinking) && present(block.signature)) signedThinkingBlocks.included++;
				if (block.thinking === "" && present(block.signature)) signatureOnlyBlocks++;
			}
		}
		const tool = anthropic
			? blocks.some((b) => b.type === "tool_use")
			: Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
		const bucket = tool ? tools : ordinary;
		if (!bucket) continue;
		if (empty.has(originalIndex)) {
			skipped++;
			continue;
		}
		bucket.eligible++;
		const included = anthropic
			? blocks.some(
					(b) =>
						(b.type === "thinking" &&
							(signed ? typeof b.thinking === "string" && present(b.signature) : present(b.thinking))) ||
						(b.type === "redacted_thinking" && present(b.data))
				)
			: policy.profile.replayCarrier === "reasoning_details"
				? Array.isArray(m.reasoning_details) && m.reasoning_details.length > 0
				: present(m.reasoning_content);
		if (!blocked && included) bucket.included++;
	}
	const expected = tools.eligible + (ordinary?.eligible ?? 0);
	const included = tools.included + (ordinary?.included ?? 0);
	const conflict = preflight.conflictingCallIds.length + preflight.conflictingAssistantMessageIndexes.length > 0;
	const coverage: Coverage = conflict
		? "conflict"
		: decision.resetThinkingHistory
			? "reset"
			: policy.profile.replayRisk === "unknown"
				? "unknown"
				: !blocked && !decision.allowThinkingRoundTrip
					? "disabled"
					: !expected
						? "none"
						: included === expected
							? "complete"
							: included
								? "partial"
								: "missing";
	return {
		model: /^[a-zA-Z0-9_./:+-]{1,128}$/.test(policy.id) && !/^sk-/i.test(policy.id) ? policy.id : "…",
		thinking:
			control === "disabled" || flag === false
				? "off"
				: control === "enabled" || control === "adaptive" || flag === true
					? "on"
					: "automatic",
		protocol: anthropic ? "Messages" : "Chat Completions",
		createdAt: Date.now(),
		delivery: blocked ? "blocked" : "sending",
		coverage,
		ordinary,
		tools,
		...(signedThinkingBlocks ? { signedThinkingBlocks } : {}),
		...(signatureOnlyBlocks ? { signatureOnlyBlocks } : {}),
		empty: skipped,
		identified,
	};
}

/** Keep only the latest dispatch. A slow request finishing later must not replace it. */
export class ReplayDiagnostics {
	latest?: ReplaySnapshot;
	lastHistory?: ReplaySnapshot;
	record(snapshot: ReplaySnapshot) {
		this.latest = snapshot;
		if (snapshot.tools.eligible || snapshot.ordinary?.eligible || snapshot.empty) this.lastHistory = snapshot;
		return (delivery: "completed" | "incomplete" | "cancelled" | "failed") => {
			if (snapshot.delivery !== "sending") return;
			const finished = { ...snapshot, delivery };
			if (this.lastHistory === snapshot) this.lastHistory = finished;
			if (this.latest === snapshot) this.latest = finished;
		};
	}
}
