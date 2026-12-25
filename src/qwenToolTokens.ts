import type { LanguageModelToolInformation } from "vscode";

type Tool = Pick<LanguageModelToolInformation, "name" | "description" | "inputSchema">;
const shortSchemaTerms = new Set(["name", "type", "object", "string", "array"]);
const maxFragment = 65536;

function eligible(text: string): boolean {
	return text.length <= maxFragment && (text.length >= 8 || shortSchemaTerms.has(text));
}

// Local counts fragmented definitions, then adds its own structural overhead.
// Count English words and identifier components once, leaving room for subwords.
// Common Chinese words can span several characters per token. Count digits
// and punctuation separately, including full-width punctuation.
function countFragment(text: string): number {
	let tokens = 0;
	for (const [part] of text.matchAll(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[ \t]+|./gsu)) {
		if (part === " ") continue;
		if (/^[A-Za-z \t]/.test(part)) tokens += Math.ceil(part.length / 8);
		else if (/[\u4e00-\u9fff]/.test(part)) tokens += 0.75;
		else if (/\p{P}/u.test(part)) tokens++;
		else tokens += Buffer.byteLength(part);
	}
	return Math.max(1, Math.ceil(tokens));
}

// Index only public definition text. Never index argument values, defaults,
// examples or input from countTokens itself. Bound work for third-party schemas.
function indexTools(tools: readonly Tool[]): Map<string, number> {
	const counts = new Map<string, number>();
	const seen = new WeakSet<object>();
	let remaining = 2_000_000;
	let fields = 20000;
	function add(text: string) {
		if (!eligible(text) || counts.has(text) || text.length > remaining) return;
		remaining -= text.length;
		counts.set(text, countFragment(text));
	}
	function schema(value: object, depth: number) {
		if (depth > 24 || seen.has(value)) return;
		seen.add(value);
		for (const key in value) {
			if (--fields < 0 || !remaining) return;
			if (!Object.hasOwn(value, key)) continue;
			const child = (value as Record<string, unknown>)[key];
			add(key);
			if (typeof child === "string" && (key === "type" || key === "description")) add(child);
			if (child && typeof child === "object" && !["default", "examples", "enum", "const"].includes(key)) {
				schema(child, depth + 1);
			}
		}
	}
	if (tools.length) {
		add("name");
		add("description");
		add("parameters");
	}
	for (const tool of tools) {
		add(tool.name);
		add(tool.description);
		const input = tool.inputSchema;
		if (input) schema(input, 0);
	}
	return counts;
}

export class QwenToolTokens {
	private inventory?: { size: number; members: WeakSet<Tool>; counts: Map<string, number> };

	// No tool marker is available on a bare string. Only use exact matches from
	// the current inventory. Structured messages bypass this registry lookup.
	estimate(text: string, readTools: () => readonly Tool[]): number | undefined {
		if (!eligible(text)) return;
		try {
			const tools = readTools();
			if (tools.length > 1024) return;
			// VS Code returns a new array of the same immutable entries until a tool changes.
			const last = this.inventory;
			if (!last || last.size !== tools.length || !tools.every((tool) => last.members.has(tool))) {
				// Cache an empty result if a malformed contribution fails indexing.
				// Otherwise each of the thousands of fragments would trigger another rebuild.
				this.inventory = { size: tools.length, members: new WeakSet(tools), counts: new Map() };
				this.inventory.counts = indexTools(tools);
			}
			return this.inventory?.counts.get(text);
		} catch {
			// The registry may be unavailable or a contributed schema may be malformed.
			return undefined;
		}
	}
}
