import * as vscode from "vscode";

type Part = vscode.LanguageModelResponsePart;
type Delivery = "none" | "text" | "other" | "tool" | "unknown";

export class VertexPrefixMismatchError extends Error {
	constructor() {
		super("Gemini could not safely continue the displayed response. No further tools were submitted.");
		this.name = "VertexPrefixMismatchError";
	}
}

/** One gate per attempt. No signatures or response content are written to diagnostics.
 * VertexApi sends tools only after validating the entire response. Never hold a tool
 * for retry: flush earlier text in order, then record the handoff before reporting it.
 */
export class VertexOutputGate implements vscode.Progress<Part>, vscode.Disposable {
	private readonly onFlushError?: () => void;
	private readonly maxBytes: number;
	private readonly bufferMs: number;
	private readonly replaying: boolean;
	private readonly cancellation: vscode.Disposable;
	private timer?: ReturnType<typeof setTimeout>;
	private disposed = false;
	private state: Delivery = "none";
	private pendingBytes = 0;
	private sentBytes = 0;
	#pending: Part[] = [];
	#prefix: string | undefined = "";
	#remaining: string;

	constructor(
		private readonly target: vscode.Progress<Part>,
		private readonly token: vscode.CancellationToken,
		options: { bufferMs?: number; maxBytes?: number; replayPrefix?: string; onFlushError?: () => void } = {}
	) {
		this.onFlushError = options.onFlushError;
		this.maxBytes = Math.min(65536, Math.max(0, Math.floor(options.maxBytes ?? 4096) || 0));
		this.bufferMs = Math.min(2000, Math.max(0, options.bufferMs || 0));
		this.#remaining = options.replayPrefix ?? "";
		this.replaying = this.#remaining.length > 0;
		if (Buffer.byteLength(this.#remaining) > this.maxBytes) throw new VertexPrefixMismatchError();
		this.cancellation = token.onCancellationRequested(() => this.dispose());
		if (this.disposed) this.cancellation.dispose();
	}

	get delivery(): Delivery {
		return this.state;
	}

	/** Empty means no output. Undefined forbids retry. This value is transient and must never be logged. */
	retryPrefix(): string | undefined {
		if (this.disposed || this.token.isCancellationRequested || this.replaying || this.state === "unknown") return;
		return this.#prefix;
	}

	report(part: Part) {
		this.checkActive();
		if (this.#remaining) {
			if (!(part instanceof vscode.LanguageModelTextPart)) this.mismatch();
			const n = Math.min(this.#remaining.length, part.value.length);
			if (this.#remaining.slice(0, n) !== part.value.slice(0, n)) this.mismatch();
			this.#remaining = this.#remaining.slice(n);
			if (n === part.value.length) return;
			part = new vscode.LanguageModelTextPart(part.value.slice(n));
		}

		const tool = part instanceof vscode.LanguageModelToolCallPart;
		if (!tool && this.state === "none" && (this.bufferMs || this.replaying)) {
			// Vertex emits text and (on some hosts) thinking chunks with string values.
			// Don't retain unknown objects, unbounded empty chunks or partial tool payloads.
			const value = "value" in part ? part.value : undefined;
			const bytes = typeof value === "string" ? Buffer.byteLength(value) : Infinity;
			if (this.pendingBytes + bytes <= this.maxBytes && this.#pending.length < 256) {
				this.#pending.push(part);
				this.pendingBytes += bytes;
				if (!this.timer && !this.replaying) {
					// One deadline from the first chunk. New chunks never extend it.
					this.timer = setTimeout(() => {
						try {
							this.flush();
						} catch {
							// Wake an idle reader so the request can stop on uncertain delivery.
							this.onFlushError?.();
						}
					}, this.bufferMs);
				}
				return;
			}
			// A retry matching already visible text must validate before any suffix escapes.
			if (this.replaying) this.mismatch();
		}
		this.flush();
		this.send(part);
	}

	complete() {
		this.checkActive();
		if (this.#remaining) this.mismatch();
		this.flush();
		this.checkActive();
		this.dispose();
	}

	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		clearTimeout(this.timer);
		this.cancellation?.dispose();
		this.#pending = [];
		this.#prefix = undefined;
		this.#remaining = "";
	}

	private mismatch(): never {
		this.dispose();
		throw new VertexPrefixMismatchError();
	}

	private checkActive() {
		if (this.disposed || this.token.isCancellationRequested) throw new vscode.CancellationError();
		if (this.state === "unknown") throw new Error("Gemini output delivery failed.");
	}

	private flush() {
		if (!this.#pending.length) return;
		clearTimeout(this.timer);
		this.timer = undefined;
		const pending = this.#pending;
		this.#pending = [];
		for (const part of pending) this.send(part);
	}

	private send(part: Part) {
		this.checkActive();
		let next: Delivery = this.state;
		if (part instanceof vscode.LanguageModelToolCallPart) next = "tool";
		else if (part instanceof vscode.LanguageModelTextPart) {
			if (next === "none") next = "text";
		} else if (next !== "tool") next = "other";

		if (next === "text" && this.#prefix !== undefined && part instanceof vscode.LanguageModelTextPart) {
			this.sentBytes += Buffer.byteLength(part.value);
			this.#prefix = this.sentBytes <= this.maxBytes ? this.#prefix + part.value : undefined;
		} else this.#prefix = undefined;

		// A throwing reporter may have already delivered the part.
		this.state = "unknown";
		try {
			this.target.report(part);
			this.state = next;
		} catch {
			this.#prefix = undefined;
			throw new Error("Gemini output delivery failed.");
		}
	}
}
