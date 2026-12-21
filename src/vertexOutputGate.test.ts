import assert from "node:assert/strict";
import { mock } from "node:test";
import type * as vscode from "vscode";

class Text {
	constructor(readonly value: string) {}
}
class Tool {
	constructor(
		readonly callId: string,
		readonly name = "read",
		readonly input = {}
	) {}
}
class Cancelled extends Error {}

function loadGate() {
	const Module = require("node:module");
	const load = Module._load;
	const id = require.resolve("./vertex/outputGate");
	const previous = require.cache[id];
	delete require.cache[id];
	try {
		Module._load = (name: string, ...args: unknown[]) =>
			name === "vscode"
				? { LanguageModelTextPart: Text, LanguageModelToolCallPart: Tool, CancellationError: Cancelled }
				: load(name, ...args);
		return require("./vertex/outputGate") as typeof import("./vertex/outputGate");
	} finally {
		Module._load = load;
		if (previous) require.cache[id] = previous;
		else delete require.cache[id];
	}
}
const { VertexOutputGate, VertexPrefixMismatchError } = loadGate();

function setup(options: ConstructorParameters<typeof VertexOutputGate>[2] = {}, after?: () => void) {
	const parts: vscode.LanguageModelResponsePart[] = [];
	const listeners = new Set<(event: unknown) => void>();
	const token = {
		isCancellationRequested: false,
		onCancellationRequested(callback: (event: unknown) => void) {
			listeners.add(callback);
			return { dispose: () => listeners.delete(callback) };
		},
	};
	const gate = new VertexOutputGate(
		{
			report: (p) => {
				parts.push(p);
				after?.();
			},
		},
		token,
		options
	);
	function cancel() {
		token.isCancellationRequested = true;
		for (const listener of listeners) listener(undefined);
	}
	return { parts, gate, cancel, listeners };
}

describe("Gemini bounded progress buffer", () => {
	beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
	afterEach(() => mock.timers.reset());

	it("streams immediately by default and retains at most a short UTF-8 text prefix", () => {
		const { gate, parts } = setup({ maxBytes: 7 });
		assert.equal(gate.retryPrefix(), "");
		gate.report(new Text("你"));
		gate.report(new Text("🌏"));
		assert.equal(gate.retryPrefix(), "你🌏");
		gate.report(new Text("!"));
		assert.equal(gate.delivery, "text");
		assert.equal(gate.retryPrefix(), undefined);
		assert.equal(parts.length, 3);
		gate.complete();
	});

	it("holds the first text for one deadline, never renewing it per part", () => {
		const { gate, parts, listeners } = setup({ bufferMs: 1000 });
		mock.timers.tick(5000);
		gate.report(new Text("a"));
		mock.timers.tick(900);
		gate.report(new Text("b"));
		assert.equal(parts.length, 0);
		assert.equal(gate.retryPrefix(), "");
		mock.timers.tick(100);
		assert.equal(gate.retryPrefix(), "ab");
		gate.report(new Text("c"));
		assert.deepEqual(parts, [new Text("a"), new Text("b"), new Text("c")]);
		gate.complete();
		assert.equal(listeners.size, 0);
	});

	it("stops buffering at the byte cap and flushes short plain completions immediately", () => {
		const { gate, parts } = setup({ bufferMs: 1000, maxBytes: 4 });
		gate.report(new Text("🌏"));
		assert.equal(parts.length, 0);
		gate.report(new Text("a"));
		assert.equal(parts.length, 2);
		assert.equal(gate.retryPrefix(), undefined);
		gate.complete();
		const normal = setup({ bufferMs: 1000 });
		normal.gate.report(new Text("short"));
		normal.gate.complete();
		assert.deepEqual(normal.parts, [new Text("short")]);
	});

	it("discards buffered output of an invalid answer and cancels the timer", () => {
		const { gate, parts, listeners } = setup({ bufferMs: 1000 });
		gate.report(new Text("private text"));
		assert.equal(gate.retryPrefix(), "");
		assert.doesNotMatch(JSON.stringify(gate), /private text/);
		gate.dispose();
		mock.timers.tick(2000);
		assert.deepEqual(parts, []);
		assert.equal(listeners.size, 0);
	});

	it("flushes text exactly once before multiple validated calls and refuses retry after handoff", () => {
		const { gate, parts } = setup({ bufferMs: 2000 });
		gate.report(new Text("Reading"));
		const first = new Tool("1");
		gate.report(first);
		assert.equal(gate.retryPrefix(), undefined);
		gate.report(new Tool("2"));
		gate.complete();
		mock.timers.tick(3000);
		assert.deepEqual(parts, [new Text("Reading"), first, new Tool("2")]);
		assert.equal(gate.delivery, "tool");
	});

	it("never retries after reasoning or other non-text output escaped", () => {
		const { gate, parts } = setup({ bufferMs: 1000 });
		const thought = { value: "thinking", id: "sample" };
		gate.report(thought);
		assert.equal(parts.length, 0);
		mock.timers.tick(1000);
		gate.report(new Text("text"));
		assert.equal(gate.delivery, "other");
		assert.equal(gate.retryPrefix(), undefined);
		assert.deepEqual(parts, [thought, new Text("text")]);
		gate.complete();
	});

	it("suppresses an exact prefix across different chunk boundaries, submitting only the validated suffix", () => {
		const { gate, parts } = setup({ replayPrefix: "Hello 🌏" });
		gate.report(new Text("Hel"));
		gate.report(new Text("lo 🌏!"));
		mock.timers.tick(3000);
		assert.equal(parts.length, 0);
		gate.report(new Tool("retry"));
		gate.complete();
		assert.deepEqual(parts, [new Text("!"), new Tool("retry")]);
		assert.equal(gate.retryPrefix(), undefined);
	});

	it("suppresses exactly one copy and preserves intentional repetitions", () => {
		const { gate, parts } = setup({ replayPrefix: "again" });
		gate.report(new Text("againagain"));
		assert.deepEqual(parts, []);
		gate.complete();
		assert.deepEqual(parts, [new Text("again")]);
	});

	it("discards an unvalidated suffix even after matching the prefix", () => {
		const { gate, parts } = setup({ replayPrefix: "read" });
		gate.report(new Text("read now"));
		gate.dispose();
		assert.equal(parts.length, 0);
	});

	it("rejects divergent, shorter, oversized or non-text replays without exposing more output or tools", () => {
		for (const part of [new Text("D"), new Tool("early"), { value: "thought", id: "sample" }, undefined]) {
			const { gate, parts } = setup({ replayPrefix: "read" });
			gate.report(new Text("rea"));
			assert.throws(() => (part ? gate.report(part) : gate.complete()), VertexPrefixMismatchError);
			assert.equal(gate.retryPrefix(), undefined);
			assert.deepEqual(parts, []);
			assert.throws(() => gate.report(new Tool("late")), Cancelled);
		}
		const { gate, parts } = setup({ replayPrefix: "same", maxBytes: 4 });
		assert.throws(() => gate.report(new Text("same12345")), VertexPrefixMismatchError);
		assert.deepEqual(parts, []);
	});

	it("cancels before and during a flush without handing off any tools", () => {
		const early = setup({ bufferMs: 500 });
		early.gate.report(new Text("hidden"));
		early.cancel();
		mock.timers.tick(500);
		assert.equal(early.parts.length, 0);
		assert.equal(early.gate.retryPrefix(), undefined);
		assert.throws(() => early.gate.complete(), Cancelled);
		const mid = setup({ bufferMs: 500 }, () => mid.cancel());
		mid.gate.report(new Text("visible"));
		mid.gate.report(new Text("hidden"));
		assert.throws(() => mid.gate.report(new Tool("unsafe")), Cancelled);
		assert.deepEqual(mid.parts, [new Text("visible")]);
		assert.equal(mid.gate.retryPrefix(), undefined);
	});

	it("marks delivery as uncertain on timer or tool reporter exceptions", () => {
		const fail = () => {
			throw new Error("secret");
		};
		const during = setup({ bufferMs: 100 }, fail);
		during.gate.report(new Text("uncertain"));
		mock.timers.tick(100);
		assert.equal(during.gate.delivery, "unknown");
		assert.equal(during.gate.retryPrefix(), undefined);
		assert.throws(() => during.gate.report(new Tool("unsafe")), /delivery failed/);
		assert.equal(during.parts.length, 1);
		during.gate.dispose();
		const tool = setup({}, fail);
		assert.throws(() => tool.gate.report(new Tool("uncertain")), /delivery failed/);
		assert.equal(tool.gate.delivery, "unknown");
		assert.equal(tool.gate.retryPrefix(), undefined);
		tool.gate.dispose();
	});
});
