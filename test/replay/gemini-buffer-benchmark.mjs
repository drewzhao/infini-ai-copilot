// Run after npm run compile with node test/replay/gemini-buffer-benchmark.mjs.
// Synthetic fault injection only. These are trade-offs under specified timings,
// not estimates of how often a live service fails or reproduces a text prefix.
import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import vscode from "./provider.cjs";

function loadGate() {
	const require = createRequire(import.meta.url);
	const hook = registerHooks({
		resolve(specifier, context, next) {
			return specifier === "vscode"
				? { shortCircuit: true, url: new URL("./provider.cjs", import.meta.url).href }
				: next(specifier, context);
		},
	});
	try {
		return require("../../out/vertex/outputGate.js");
	} finally {
		hook.deregister();
	}
}

const { VertexOutputGate, VertexPrefixMismatchError } = loadGate();

// Visible preamble bytes, time from first preamble to tool validation, parallel call count.
// Include a large preamble to exercise the byte cap independently of the timeout.
const synthetic = [
	[64, 150, 1],
	[128, 600, 1],
	[64, 900, 2],
	[128, 1200, 2],
	[256, 1800, 8],
	[128, 2400, 1],
	[2048, 6000, 2],
	[5120, 700, 1],
];

function simulate([bytes, durationMs, calls], bufferMs, fault) {
	let firstMs;
	const output = [];
	const started = Date.now();
	const progress = {
		report(part) {
			if (part instanceof vscode.LanguageModelTextPart) firstMs ??= Date.now() - started;
			output.push(part);
		},
	};
	const attempt = (replayPrefix) =>
		new VertexOutputGate(progress, vscode.CancellationToken.None, { bufferMs, replayPrefix });
	const text = "x".repeat(bytes);
	const tools = Array.from({ length: calls }, (_, i) => new vscode.LanguageModelToolCallPart(String(i), "read", {}));
	let gate = attempt();
	try {
		// All text arrives up front. Advance to the deadline first so the virtual
		// clock reads the exact flush time even for a much later tool call.
		gate.report(new vscode.LanguageModelTextPart(text));
		const deadline = Math.min(durationMs, bufferMs);
		mock.timers.tick(deadline);
		mock.timers.tick(durationMs - deadline);
		if (fault) {
			// An unsigned call fails validation before any tool is submitted.
			const prefix = gate.retryPrefix();
			gate.dispose();
			if (prefix === undefined) return false;
			gate = attempt(prefix);
			const second = fault === "same" ? text : "y".repeat(bytes);
			try {
				gate.report(new vscode.LanguageModelTextPart(second));
			} catch (error) {
				if (!(error instanceof VertexPrefixMismatchError)) throw error;
				assert.deepEqual(output, [new vscode.LanguageModelTextPart(text)]);
				return false;
			}
		}
		for (const tool of tools) gate.report(tool);
		gate.complete();
		const expected = fault === "changed" ? "y".repeat(bytes) : text;
		assert.deepEqual(output, [new vscode.LanguageModelTextPart(expected), ...tools]);
		return fault ? true : firstMs;
	} finally {
		gate.dispose();
	}
}

export function benchmark(samples = synthetic) {
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	try {
		return [0, 1000, 2000].map((bufferMs) => {
			const delays = samples.map((sample) => simulate(sample, bufferMs));
			return {
				bufferMs,
				samples: samples.length,
				avgDelayMs: Math.round(delays.reduce((sum, delay) => sum + delay, 0) / samples.length),
				maxDelayMs: Math.max(...delays),
				recoveredSameText: samples.filter((sample) => simulate(sample, bufferMs, "same")).length,
				recoveredChangedText: samples.filter((sample) => simulate(sample, bufferMs, "changed")).length,
			};
		});
	} finally {
		mock.timers.reset();
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	console.log(
		"Synthetic preambles. Added first-text latency on success and recoveries after an injected invalid call."
	);
	console.table(benchmark());
}
