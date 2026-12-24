import { createHmac, randomBytes } from "node:crypto";

// VS Code 1.151's BYOK proxy wraps provider errors in 502. Copilot can then
// repeat the callback five times (~16 s), with no logical turn ID or original
// Retry-After. Remember only terminal failures, never replies or raw inputs.
interface TerminalFailure {
	id: string;
	status?: number;
	cancelled: boolean;
	expires: number;
	remaining: number;
}

export class RepeatedBridgeFailure extends Error {
	constructor(readonly previous: TerminalFailure) {
		const reason = previous.cancelled ? "cancelled" : previous.status ? `HTTP ${previous.status}` : "network error";
		super(
			`GenStudio request stopped (${reason}). Duplicate retry skipped. See GenStudio: Show Diagnostics (${previous.id}).`
		);
	}
}

export class BridgeRetries {
	private readonly salt = randomBytes(32);
	private readonly recent = new Map<string, TerminalFailure>();

	clear() {
		this.recent.clear();
	}

	key(group: string, url: string, headers: Record<string, string>, body: string) {
		if (!headers["session-id"]) return;
		// Includes the account, protocol, endpoint, session, model, tools and full history.
		return createHmac("sha256", this.salt)
			.update(JSON.stringify([group, url, headers]))
			.update(body)
			.digest("hex");
	}

	check(key: string, now = Date.now()) {
		const previous = this.recent.get(key);
		if (!previous) return;
		if (now >= previous.expires) {
			this.recent.delete(key);
			return;
		}
		// Do not extend the cooldown on each callback. The next real turn,
		// even with identical text, can run immediately after the fifth retry.
		if (--previous.remaining === 0) this.recent.delete(key);
		throw new RepeatedBridgeFailure(previous);
	}

	remember(key: string, id: string, status: number | undefined, cancelled: boolean, now = Date.now()) {
		for (const [k, failure] of this.recent) if (failure.expires <= now) this.recent.delete(k);
		if (this.recent.size >= 128) this.recent.delete(this.recent.keys().next().value!);
		this.recent.set(key, { id, status, cancelled, expires: now + 30_000, remaining: 5 });
	}
}
