import { readFile, writeFile } from "node:fs/promises";

// A live model endpoint does not imply an Agent ran in VS Code.
export const simulatedHarness = "simulated-vscode-host";

export async function report(mode, results, file, extra = {}) {
	const { version } = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"));
	const value = {
		format: 1,
		mode,
		harness: "unknown",
		extension: version,
		at: new Date().toISOString(),
		...extra,
		results,
	};
	if (file) await writeFile(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
	print(value);
}

// Every request must match, including empty replies. Availability of actual
// upstream reasoning samples is a separate coverage gate per model and protocol.
export function evaluate(rows) {
	const sessions = rows.map((row) => {
		const checks = row.checks.filter((c) => c.step === "resume");
		const total = (k) => checks.reduce((sum, c) => sum + c[k], 0);
		const pass =
			row.complete === true &&
			checks.length === row.requestedRestarts &&
			checks.length === row.completedRestarts &&
			checks.length > 0 &&
			row.checks.every((c) => c.turnErrors === 0 && c.expected === c.matched && c.unexpected === 0);
		return {
			row,
			pass,
			matched: total("matched"),
			expected: total("expected"),
			ordinary: total("ordinary"),
			tool: total("tool"),
			signatures: total("signatures"),
			empty: total("empty"),
		};
	});
	const groups = Object.groupBy(sessions, (s) => s.row.id + " " + s.row.protocol);
	const gaps = [];
	for (const [label, group] of Object.entries(groups)) {
		const fields = group[0].row.protocol === "messages" ? ["ordinary", "tool", "signatures"] : ["ordinary", "tool"];
		for (const key of fields) if (!group.some((s) => s[key] > 0)) gaps.push(label + " " + key);
	}
	return { sessions, gaps };
}

export function print(data) {
	if (data.format !== 1 || !Array.isArray(data.results) || !data.results.length)
		throw Error("Expected a GenStudio replay report");
	console.log(
		data.mode,
		"harness",
		data.harness ?? "unknown",
		"extension",
		data.extension,
		"at",
		data.at,
		data.vscode ?? "",
		data.paths?.join(",") ?? ""
	);
	const { sessions, gaps } = evaluate(data.results);
	for (const { row, pass, matched, expected, ordinary, tool, signatures, empty } of sessions) {
		console.log(
			!pass ? "FAIL" : ordinary && tool ? "PASS" : "MATCH (source coverage partial)",
			row.id,
			row.protocol,
			"restarts",
			row.completedRestarts + "/" + row.requestedRestarts,
			"reasoning",
			matched + "/" + expected,
			"(ordinary",
			ordinary,
			"tool",
			tool,
			"signatures",
			signatures,
			"empty",
			empty + ")",
			row.error ?? ""
		);
		if (!pass) process.exitCode = 1;
	}
	for (const gap of gaps) console.error("MISSING SAMPLE", gap);
	if (gaps.length) process.exitCode = 1;
}
