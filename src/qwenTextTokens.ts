// An offline estimate for Qwen4-Max on GenStudio Cloud Chat Completions.
// This is for the extension's input display and VS Code countTokens calls.
// Never use it to relax a request limit or replace measured API usage.
export function qwenTextTokens(text: string): number {
	// Count ASCII words, indentation, punctuation and Han runs separately.
	// English words often absorb a leading space. Long runs split into
	// subwords. Count digits individually, even inside identifiers.
	const runs = /[A-Za-z]+|[0-9]+|[\u4e00-\u9fff]+|[ \t]+|[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|\r?\n|./gsu;
	let tokens = 0;
	let han = 0;
	let match;
	while ((match = runs.exec(text))) {
		const part = match[0];
		if (part === " ") continue;
		const c = part[0];
		if (c >= "\u4e00" && c <= "\u9fff") han += part.length;
		else if (c >= "0" && c <= "9") tokens += part.length;
		else if (/[A-Za-z \t]/.test(c)) tokens += Math.ceil(part.length / 8);
		else if (c.charCodeAt(0) < 128) tokens += Math.ceil(part.length / 2);
		else if (/[\p{P}\s]/u.test(part)) tokens++;
		else tokens += Buffer.byteLength(part);
	}
	// Common Chinese prose has multi-character tokens. Round only once,
	// so punctuation separating short phrases does not inflate every run.
	return Math.max(text.length ? 1 : 0, tokens + Math.ceil(han * 0.6));
}
