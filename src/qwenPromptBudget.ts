import { createHash } from "crypto";
import { isNearInputLimit } from "./requestDiagnostics";
import { QWEN4_MAX_CONTEXT } from "./tokenBudget";

type PromptMeasurement = { count: number; input: number; digest: string };

function fingerprint(body: Record<string, unknown>, count: number): string {
	// Include the tool schemas and all request controls except the output cap.
	const { messages, ...controls } = body;
	delete controls.max_tokens;
	delete controls.max_completion_tokens;
	return createHash("sha256")
		.update(JSON.stringify(controls))
		.update(JSON.stringify((messages as unknown[]).slice(0, count)))
		.digest("hex");
}

/**
 * A UTF-8 byte count alone can grossly overstate the cost of Chinese text.
 * Reduce the normal reserve only for a measured, near-full prompt followed
 * by an exact continuation. No message text or counters survive a restart.
 */
export class QwenPromptBudget {
	private readonly recent = new Map<string, PromptMeasurement>();

	clear(): void {
		this.recent.clear();
	}

	remember(scope: string, body: Record<string, unknown>, inputLimit: number, input: number): void {
		this.recent.delete(scope);
		const messages = body.messages;
		if (
			!isNearInputLimit(input, inputLimit) ||
			input > inputLimit ||
			!Array.isArray(messages) ||
			!messages.length ||
			!messages.every(textMessage)
		)
			return;
		if (this.recent.size >= 32) this.recent.delete(this.recent.keys().next().value!);
		this.recent.set(scope, { count: messages.length, input, digest: fingerprint(body, messages.length) });
	}

	remaining(scope: string, body: Record<string, unknown>, inputLimit: number): number | undefined {
		const last = this.recent.get(scope);
		const messages = body.messages;
		if (
			!last ||
			!Array.isArray(messages) ||
			messages.length < last.count ||
			!messages.every(textMessage) ||
			last.digest !== fingerprint(body, last.count)
		)
			return;
		const extra = messages.length === last.count ? 0 : Buffer.byteLength(JSON.stringify(messages.slice(last.count)));
		// Bound the estimate by the maximum *accepted* input. Reducing output
		// cannot make an overlong prompt valid. Leave that decision to the API.
		return QWEN4_MAX_CONTEXT - Math.min(inputLimit, last.input + extra);
	}
}

function textMessage(m: unknown): boolean {
	if (!m || typeof m !== "object") return false;
	const { content, tool_calls } = m as Record<string, unknown>;
	return typeof content === "string" || (content == null && Array.isArray(tool_calls));
}
