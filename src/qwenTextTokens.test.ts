import assert from "node:assert/strict";
import { qwenTextTokens } from "./qwenTextTokens";

describe("Qwen4 long text estimates", () => {
	it("counts Han characters across phrases and preserves punctuation and line breaks", () => {
		assert.equal(qwenTextTokens(""), 0);
		assert.equal(qwenTextTokens("中文".repeat(100)), 120);
		assert.equal(qwenTextTokens("中。文。中。文。中。"), 8);
		assert.equal(qwenTextTokens("你好\r\n世界"), qwenTextTokens("你好\n世界"));
		assert.equal(qwenTextTokens("😀"), 4);
	});
	it("keeps numbers, indentation and mixed identifiers in code, JSON and tool results", () => {
		assert.equal(qwenTextTokens("  return 中文42;"), 7);
		assert.equal(qwenTextTokens('{"日志":123}'), 8);
		assert.ok(qwenTextTokens("    longVariableName") > qwenTextTokens("short"));
		assert.ok(qwenTextTokens("log 200\n".repeat(1024)) > qwenTextTokens("log ok\n".repeat(1024)));
	});
	it("counts large runs without truncating an input, even across many calls", () => {
		const large = "中文".repeat(400000);
		assert.equal(qwenTextTokens(large), 480000);
		assert.equal(qwenTextTokens("4".repeat(100000)), 100000);
		assert.equal(qwenTextTokens(large + "。"), 480001);
	});
});
