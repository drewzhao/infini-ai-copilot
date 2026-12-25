import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// The stable provider API has no host input estimate. Compare independently
// measured counts offline. A model's output allowance is never an estimate.
function fields(row, names) {
	if (!row || typeof row !== "object" || Array.isArray(row) || !Object.keys(row).every((k) => names.includes(k)))
		throw new Error("Unexpected observation fields");
}

function count(n) {
	if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid token count");
	return n;
}

function compare(harness, sample) {
	const local = harness === "Local";
	fields(sample, local ? ["render", "tools", "lastInput", "apiInput"] : ["hostEstimate", "apiInput"]);
	const apiInput = count(sample.apiInput);
	if (!apiInput) throw new Error("Missing measured input");

	// Local 1.151.1 uses the larger of the rendered estimate plus tools
	// and the last known prompt size for the post-render compaction check.
	let hostEstimate;
	if (local) {
		const rendered = count(sample.render) + count(sample.tools);
		hostEstimate = Math.max(count(rendered), sample.lastInput === null ? 0 : count(sample.lastInput));
	} else {
		hostEstimate = count(sample.hostEstimate);
	}
	if (!hostEstimate) throw new Error("Missing host estimate");
	const errorTokens = hostEstimate - apiInput;
	return { hostEstimate, apiInput, errorTokens, errorPercent: (100 * errorTokens) / apiInput };
}

export function compareRestarts(samples) {
	if (!Array.isArray(samples) || !samples.length) throw new Error("Expected at least one restart");
	return samples.map((row) => {
		fields(row, ["harness", "before", "resumed", "followUp"]);
		const { harness } = row;
		if (harness !== "Copilot" && harness !== "Local") throw new Error("Unknown harness");
		const before = compare(harness, row.before);
		const resumed = compare(harness, row.resumed);
		return {
			harness,
			before,
			resumed,
			changePercentagePoints: resumed.errorPercent - before.errorPercent,
			...(row.followUp !== undefined && { followUp: compare(harness, row.followUp) }),
		};
	});
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		const report = compareRestarts(JSON.parse(readFileSync(0, "utf8")));
		console.log(JSON.stringify(report, null, 2));
	} catch {
		// Even a JSON parse error can otherwise echo part of the input.
		console.error("Expected sanitized paired token counts on stdin. See test/replay/README.md.");
		process.exitCode = 1;
	}
}
