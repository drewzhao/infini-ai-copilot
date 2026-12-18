// Independent of the provider's conversion and replay code. The ledger lives in
// the parent process only. Never send expected signatures back to a worker.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export class Failure extends Error {}

function signatureSlots(parts) {
	let call = 0;
	return parts.flatMap((p) => {
		const location = p.functionCall ? ++call : p.thought ? "thought" : "text";
		return p.thoughtSignature ? [{ location, signature: p.thoughtSignature }] : [];
	});
}

const calls = (parts) => parts.filter((p) => p.functionCall).map((p) => p.functionCall);
const visible = (parts) =>
	parts
		.filter((p) => !p.thought && p.text)
		.map((p) => p.text)
		.join("");

const digest = (raw) => createHash("sha256").update(raw).digest("hex");

// The initial body already passed the full ledger. Derive the only permissible
// retry from it, independently of the provider, before forwarding another byte.
export function signatureRetry(raw, location, check) {
	const body = JSON.parse(raw);
	const [, messageIndex, partIndex] =
		location.match(/^contents\[(\d+)\]\.parts\[(\d+)\]\.data: required oneof field$/) ?? [];
	let rejected = false,
		omitted = 0;
	for (const [i, message] of body.contents.entries()) {
		if (message.role !== "model" || calls(message.parts).length || !visible(message.parts).trim()) continue;
		message.parts = message.parts.filter((part, j) => {
			if (
				part.text !== "" ||
				!part.thoughtSignature ||
				part.thought ||
				!Object.keys(part).every((k) => ["text", "thoughtSignature", "thought"].includes(k))
			)
				return true;
			if (i === Number(messageIndex) && j === Number(partIndex)) rejected = true;
			omitted++;
			return false;
		});
	}
	if (!rejected || omitted > check.ordinary) throw new Failure("ineligible signature retry");
	const expected = digest(JSON.stringify(body));
	return (retry) => {
		if (digest(retry) !== expected) throw new Failure("modified signature retry");
		return {
			...check,
			attemptedSignatures: check.signatures,
			omittedSignatures: omitted,
			ordinary: check.ordinary - omitted,
			signatures: check.signatures - omitted,
		};
	};
}

export function geminiLedger() {
	const turns = [];
	let tools;
	return {
		check(body, step) {
			const declarations = body.tools?.flatMap((t) => t.functionDeclarations);
			if (!isDeepStrictEqual(declarations?.map((fn) => fn.name).sort(), ["read_north", "read_south"]))
				throw new Failure("tools");
			for (const tool of declarations) {
				if ("parameters" in tool || tool.parametersJsonSchema?.additionalProperties !== false)
					throw new Failure("tool JSON Schema");
			}
			tools ??= body.tools;
			if (!isDeepStrictEqual(tools, body.tools)) throw new Failure("tool inventory");
			const entries = body.contents;
			if (entries?.length !== turns.length * 2 + 1) throw new Failure("turn count");
			let ordinary = 0,
				tool = 0,
				responses = 0;
			for (let i = 0; i < entries.length; i++) {
				const { role, parts } = entries[i];
				const index = Math.floor(i / 2);
				if (!Array.isArray(parts)) throw new Failure("parts");
				if (i % 2) {
					const original = turns[index].parts;
					if (role !== "model" || visible(parts) !== visible(original)) throw new Failure("assistant text");
					if (!isDeepStrictEqual(calls(parts), calls(original))) throw new Failure("call identity");
					const signed = signatureSlots(original);
					if (!isDeepStrictEqual(signatureSlots(parts), signed)) throw new Failure("signature replay");
					// Unsigned thought summaries are display-only. Preserve every
					// signed part and its placement among visible text and calls.
					const replayable = original.filter((p) => p.thoughtSignature || (!p.thought && p.text !== ""));
					if (signed.length && !isDeepStrictEqual(parts, replayable)) throw new Failure("signed parts");
					if (calls(original).length) tool += signed.length;
					else ordinary += signed.length;
					continue;
				}
				if (role !== "user") throw new Failure("user");
				const input = turns[index]?.step ?? step;
				if (input.prompt) {
					if (!isDeepStrictEqual(parts, [{ text: input.prompt }])) throw new Failure("user text");
					continue;
				}
				const prior = calls(turns[index - 1].parts);
				if (!prior.length || parts.length !== prior.length) throw new Failure("result grouping");
				for (const [j, { name, id, args }] of prior.entries()) {
					const result = parts[j].functionResponse;
					if (result?.name !== name || result.id !== id) throw new Failure("result identity");
					if (result.response?.name !== undefined && result.response.name !== name) throw new Failure("result name");
					const value = result.response?.content ?? result.response?.output;
					if (!input.results[args.record] || value !== input.results[args.record]) throw new Failure("result value");
					responses++;
				}
			}
			return { step: step.name, ordinary, tool, responses, signatures: ordinary + tool };
		},
		record(sse, step, evidence = {}) {
			const parts = [],
				usage = {};
			let stop = false;
			for (const line of sse.split(/\r?\n/)) {
				if (!line.startsWith("data:")) continue;
				const text = line.slice(5).trim();
				if (!text || text === "[DONE]") continue;
				const event = JSON.parse(text);
				if (event.error || event.candidates?.length > 1 || event.promptFeedback?.blockReason)
					throw new Failure("stream");
				const candidate = event.candidates?.[0];
				if (candidate?.finishReason) {
					if (stop || candidate.finishReason !== "STOP") throw new Failure("finish");
					stop = true;
				}
				parts.push(...(candidate?.content?.parts ?? []));
				Object.assign(usage, event.usageMetadata);
			}
			const called = calls(parts);
			evidence.stopped = stop;
			evidence.calls = called.length;
			evidence.receivedSignatures = signatureSlots(parts).length;
			if (!stop || !parts.length) throw new Failure("incomplete");
			const ids = called.map((c) => c.id).filter((id) => id !== undefined);
			if (new Set(ids).size !== ids.length || ids.some((id) => !id)) throw new Failure("call ID");
			const actions = called.map(({ name, args }) => ({ name, args })).sort((a, b) => a.name.localeCompare(b.name));
			for (const field of [
				"promptTokenCount",
				"candidatesTokenCount",
				"thoughtsTokenCount",
				"cachedContentTokenCount",
				"toolUsePromptTokenCount",
			]) {
				if (usage[field] !== undefined && (!Number.isSafeInteger(usage[field]) || usage[field] < 0))
					throw new Failure("invalid counter");
			}
			if (!isDeepStrictEqual(actions, step.calls ?? [])) {
				evidence.expectedCalls = step.calls?.length ?? 0;
				evidence.promptTokens = usage.promptTokenCount;
				evidence.cachedTokens = usage.cachedContentTokenCount;
				throw new Failure("unexpected calls");
			}
			turns.push({ step, parts });
			return {
				calls: called.length,
				nativeIds: ids.length,
				receivedSignatures: signatureSlots(parts).length,
				answer: step.expected === undefined || visible(parts).trim() === step.expected,
				promptTokens: usage.promptTokenCount + (usage.toolUsePromptTokenCount ?? 0),
				outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
				cachedTokens: usage.cachedContentTokenCount,
			};
		},
	};
}
