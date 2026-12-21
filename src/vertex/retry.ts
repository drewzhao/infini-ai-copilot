import { createHash } from "crypto";
import type { RequestRun } from "../requestDiagnostics";
import type { ReplaySnapshot } from "../replayDiagnostics";
import type { VertexContent, VertexPart, VertexRequestBody } from "./vertexTypes";

function emptySignedText(part: VertexPart | undefined) {
	return !!part && "text" in part && part.text === "" && !!part.thoughtSignature && !part.thought;
}

function ordinaryText(message: VertexContent | undefined) {
	return (
		message?.role === "model" &&
		!message.parts.some((p) => "functionCall" in p) &&
		message.parts.some((p) => "text" in p && !p.thought && p.text.trim().length)
	);
}

/**
 * WORKAROUND(gemini-empty-text): GenStudio Cloud sometimes returns HTTP 400
 * ("required oneof field") when replaying a {text: "", thoughtSignature}
 * part it previously returned. The error identifies a part, not the failing
 * service or an invalid signature. Keep normal replay intact by default.
 * Retry once only for that exact error on an ordinary reply. Preserve visible
 * text, tool turns and the original stored history.
 * Remove this retry and RejectedEmptySignatures together once affected routes
 * reliably accept unchanged signed empty text parts in multi-turn tests.
 */
export function retryWithoutEmptyTextSignatures(
	body: VertexRequestBody,
	status: number,
	error: string,
	snapshot: ReplaySnapshot
) {
	if (status !== 400) return;
	const location = /contents\[(\d+)\]\.parts\[(\d+)\]\.data: required oneof field/.exec(error);
	if (!location) return;
	const message = Number(location[1]);
	const part = Number(location[2]);
	const rejected = body.contents[message];
	if (!ordinaryText(rejected) || !emptySignedText(rejected.parts[part])) return;

	// The one recovery attempt can omit several optional parts. Only the
	// position named in the error is evidence for subsequent requests.
	return {
		...omitEmptyText(body, snapshot, "omittedEmptySignatures", () => true),
		rejected: { message, part },
	};
}

function omitEmptyText(
	body: VertexRequestBody,
	snapshot: ReplaySnapshot,
	counter: "omittedEmptySignatures" | "skippedRejectedSignatures",
	omit: (message: number, part: number) => boolean
) {
	let omitted = 0,
		lostTurns = 0;
	const contents = body.contents.map((message, i) => {
		if (!ordinaryText(message)) return message;
		const parts = message.parts.filter((part, j) => !emptySignedText(part) || !omit(i, j));
		if (parts.length === message.parts.length) return message;
		omitted += message.parts.length - parts.length;
		if (!parts.some((p) => "thoughtSignature" in p && p.thoughtSignature)) lostTurns++;
		return { ...message, parts };
	});
	if (!omitted) return { body, snapshot };
	const ordinary = snapshot.ordinary && {
		...snapshot.ordinary,
		included: Math.max(0, snapshot.ordinary.included - lostTurns),
	};
	const remaining = (ordinary?.included ?? 0) + snapshot.tools.included;
	const adjusted: ReplaySnapshot = {
		...snapshot,
		ordinary,
		[counter]: omitted,
		coverage: snapshot.coverage === "conflict" ? "conflict" : remaining ? "partial" : "missing",
	};
	return { body: { ...body, contents }, snapshot: adjusted };
}

// Bind each decision to the original history through this reply, including
// its signatures. Appending a new turn is safe; editing a prior turn is not.
function partKeys(scope: string, body: VertexRequestBody) {
	const prefix = createHash("sha256").update(scope);
	let next = 0;
	return (message: number, part: number) => {
		while (next <= message) prefix.update(JSON.stringify(body.contents[next++]));
		return prefix.copy().update(String(part)).digest("hex");
	};
}

/**
 * WORKAROUND(gemini-empty-text): Avoid repeating the same 400 on every turn.
 * After a complete retry, skip only the part named in the error for this chat
 * and history prefix. Other parts omitted on retry remain eligible for replay.
 * Keep bounded fingerprints in provider memory only.
 */
export class RejectedEmptySignatures {
	private readonly scopeByPart = new Map<string, string>();

	clear() {
		this.scopeByPart.clear();
	}

	prepare(scope: string | undefined, original: VertexRequestBody, snapshot: ReplaySnapshot) {
		if (!scope || !snapshot.identified) return { body: original, snapshot, confirm: undefined };
		// Avoid hashing long histories and images in unaffected chats.
		let prepared = { body: original, snapshot };
		if (Array.from(this.scopeByPart.values()).includes(scope)) {
			const key = partKeys(scope, original);
			prepared = omitEmptyText(original, snapshot, "skippedRejectedSignatures", (i, j) =>
				this.scopeByPart.has(key(i, j))
			);
		}

		// Resolve the wire position against the unfiltered reply. A prior
		// omission may have shifted the server's parts[] index.
		const confirm = ({ message, part }: { message: number; part: number }) => {
			const sent = prepared.body.contents[message].parts[part];
			const originalIndex = original.contents[message].parts.indexOf(sent);
			if (originalIndex < 0) return;
			const digest = partKeys(scope, original)(message, originalIndex);
			this.scopeByPart.set(digest, scope);
			if (this.scopeByPart.size > 256) this.scopeByPart.delete(this.scopeByPart.keys().next().value!);
		};
		return { ...prepared, confirm };
	}
}

// The transport retry limit also bounds re-generation. Never let a retry
// recursively restart, or use a signature from a neighboring part.
export function signatureRetryDecision(options: {
	run: RequestRun;
	wire: RequestRun["wire"];
	prefix: string | undefined;
	eligible: boolean;
	long: boolean;
	cancelled: boolean;
	enabled: boolean;
	mode: string;
	budget: number;
}) {
	const { run, wire, prefix } = options;
	if (options.cancelled) return "cancelled";
	if (!options.eligible) return "no_tools";
	if (options.long) return "long_decode";
	if (run.signatureRetried) return "already_retried";
	if (!options.enabled || options.mode === "off") return "disabled";
	if (!Number.isSafeInteger(options.budget) || run.attemptCount >= options.budget) return "no_budget";
	if (wire?.firstCallSignature !== "absent" || wire.finishReason !== "STOP" || wire.malformed) return "wire_mismatch";
	if (
		prefix === undefined ||
		run.delivery.uncertain ||
		run.delivery.toolsAttempted ||
		(prefix && options.mode !== "matchPrefix")
	)
		return "output_delivered";
	return prefix ? "retry_matching_prefix" : "retry";
}
