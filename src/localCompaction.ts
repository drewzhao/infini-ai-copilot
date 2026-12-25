import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { CompactionBinding } from "./copilotCompaction";
import type { OpenAIChatMessage } from "./openai/openaiTypes";
import { openAIReplayPrefix } from "./replayFingerprint";

type History = readonly OpenAIChatMessage[];
const open = "<conversation-summary>\n";
const close = "\n</conversation-summary>\n";
const hint =
	"\nIf you need specific details from before compaction (such as exact code snippets, error messages, tool results, or content you previously generated), use the read_file tool to look up the full uncompacted conversation transcript at: ";

// Only the Local 1.151 workspace layout we have verified. The path is
// reconstructed for comparison only. Never open the file or persist the path.
export function localTranscript(storage: string | undefined, id: string | undefined, messages: History) {
	if (!storage || !id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return;
	const memory = text(messages[1]);
	if (messages[0]?.role !== "system" || !memory?.includes("<userMemory>") || !memory.includes("<repoMemory>")) return;
	return join(dirname(storage), "GitHub.copilot-chat", "transcripts", id + ".jsonl");
}

function text(message?: OpenAIChatMessage) {
	if (
		message?.role === "user" &&
		typeof message.content === "string" &&
		!message.name &&
		!message.tool_calls &&
		!message.tool_call_id
	)
		return message.content;
}

function target(messages: History, pending: OpenAIChatMessage, body: string, transcript: string) {
	const prefix = openAIReplayPrefix([messages[0], messages[1], { role: "user", content: body }, pending]);
	// A window can share a replay store. Bind the workspace even if the
	// host did not append the optional transcript hint to its summary.
	return createHash("sha256").update("local-background-v1").update(prefix.historyKey).update(transcript).digest("hex");
}

// Local summarizes H while generating an answer to H. With a pending user
// turn it retains that user and all subsequent turns after the summary.
// Do not guess the anchor of an in-flight tool round or a blocking summary.
export function prepareLocalBinding(
	messages: History,
	transcript: string
): ((summary: string) => CompactionBinding | undefined) | undefined {
	const instruction = text(messages.at(-1));
	const pending = messages.at(-2);
	if (
		!instruction?.startsWith(
			"The conversation has grown too large for the context window and must be compacted now.\n\n"
		) ||
		!instruction.endsWith(
			"Do NOT call any tools. Your ONLY task right now is to produce a comprehensive summary of the conversation so far.\n"
		) ||
		!pending ||
		!text(pending)?.includes("<userRequest>") ||
		messages.at(-3)?.role !== "assistant"
	)
		return;
	const source = openAIReplayPrefix(messages.slice(0, -1));
	const leading = messages.slice(0, 2);
	return (summary) => {
		const parts = summary.split(/<\/?summary>/);
		if (parts.length !== 3 || !summary.includes("<summary>" + parts[1] + "</summary>")) return;
		const body = parts[1].trim();
		if (!body || body.includes(hint) || /<\/?conversation-summary>/.test(body)) return;
		return {
			source: source.historyKey,
			sourceTools: source.toolHistoryKey,
			target: target(leading, pending, body, transcript),
		};
	};
}

function localSummary(messages: History, transcript: string) {
	const frame = text(messages[2]);
	if (!frame?.startsWith(open) || !frame.endsWith(close) || !text(messages[3]) || messages[4]?.role !== "assistant")
		return;
	const content = frame.slice(open.length, -close.length);
	const start = content.indexOf(hint);
	if (start < 0) return content;
	const prefix = hint + '"' + transcript + '"';
	const suffix = '\nExample usage: read_file(filePath: "' + transcript + '")';
	const tail = content.slice(start);
	if (!tail.startsWith(prefix) || !tail.endsWith(suffix)) return;
	const count = tail.slice(prefix.length, -suffix.length);
	if (count && !/^\nAt the time this summary was created, the transcript had \d{1,10} lines\.$/.test(count)) return;
	return content.slice(0, start);
}

// After an interrupted tool round, Local 1.151 can reopen the pending user
// turn without the date and reminder. Rebuild a *lookup only* candidate from
// the immediately following turn. Both the completed summary binding and the
// original tool entry must match before we may use the follow-up fingerprint.
// Never strip user text, invent a date, read a transcript or edit the request.
function interruptedTurn(messages: History) {
	const bare = text(messages[3]);
	const calls = messages[4].tool_calls;
	const result = messages[5];
	const next = text(messages[6]);
	if (
		!bare?.startsWith("<userRequest>\n") ||
		!bare.endsWith("\n</userRequest>\n") ||
		calls?.length !== 1 ||
		!calls[0].id ||
		result?.role !== "tool" ||
		result.tool_call_id !== calls[0].id ||
		!next ||
		messages[7]?.role !== "assistant"
	)
		return;
	const start = next.indexOf("<userRequest>\n");
	if (start <= 0 || start > 8192) return;
	const reminder = next.slice(0, start);
	if (
		!/^<context>\nThe current date is \d{4}-\d{2}-\d{2}\.\n<\/context>\n<reminderInstructions>\n[^<>]+\n<\/reminderInstructions>\n$/.test(
			reminder
		)
	)
		return;
	return { ...messages[3], content: reminder + bare };
}

export function localRetainedTarget(messages: History, transcript: string) {
	const body = localSummary(messages, transcript);
	if (!body) return;
	const restored = interruptedTurn(messages);
	if (!restored) return { target: target(messages, messages[3], body, transcript) };
	const history = messages.slice(0, 7);
	history[3] = restored;
	return {
		target: target(messages, restored, body, transcript),
		followUp: { index: history.length, prefix: openAIReplayPrefix(history) },
	};
}
