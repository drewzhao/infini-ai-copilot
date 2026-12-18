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

/** Some upstream protobuf parsers treat text:"" as an unset oneof. Only
 * retry a location-specific rejection of this optional final text signature.
 * Never alter the stored response, tools, tool signatures or visible text. */
export function retryWithoutEmptyTextSignatures(
	body: VertexRequestBody,
	status: number,
	error: string,
	snapshot: ReplaySnapshot
) {
	if (status !== 400) return;
	const location = /contents\[(\d+)\]\.parts\[(\d+)\]\.data: required oneof field/.exec(error);
	if (!location) return;
	const rejected = body.contents[Number(location[1])];
	if (!ordinaryText(rejected) || !emptySignedText(rejected.parts[Number(location[2])])) return;

	let omitted = 0,
		lostTurns = 0;
	const contents = body.contents.map((message) => {
		if (!ordinaryText(message)) return message;
		const parts = message.parts.filter((part) => !emptySignedText(part));
		if (parts.length === message.parts.length) return message;
		omitted += message.parts.length - parts.length;
		if (!parts.some((p) => "thoughtSignature" in p && p.thoughtSignature)) lostTurns++;
		return { ...message, parts };
	});
	const ordinary = snapshot.ordinary && {
		...snapshot.ordinary,
		included: Math.max(0, snapshot.ordinary.included - lostTurns),
	};
	const remaining = (ordinary?.included ?? 0) + snapshot.tools.included;
	const retried: ReplaySnapshot = {
		...snapshot,
		ordinary,
		omittedEmptySignatures: omitted,
		coverage: snapshot.coverage === "conflict" ? "conflict" : remaining ? "partial" : "missing",
	};
	return { body: { ...body, contents }, snapshot: retried };
}
