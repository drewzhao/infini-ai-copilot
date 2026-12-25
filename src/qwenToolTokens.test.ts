import assert from "assert/strict";
import { QwenToolTokens } from "./qwenToolTokens";

const description = "Read a range of lines from a file in the current project.";
const parameter = "The first line to include in the result.";
const tool = {
	name: "readProjectFile",
	description,
	inputSchema: {
		type: "object",
		properties: { startLine: { type: "integer", description: parameter } },
		required: ["startLine"],
	},
};

describe("Qwen4 Local tool definition estimates", () => {
	it("counts individual schema fragments without counting the JSON wrapper again", () => {
		const tokens = new QwenToolTokens();
		const count = (text: string) => tokens.estimate(text, () => [tool]);
		assert.equal(count("name"), 1);
		assert.equal(count("type"), 1);
		assert.equal(count("parameters"), 2);
		assert.equal(count("properties"), 2);
		assert.equal(count(tool.name), 3);
		assert.equal(count("startLine"), 2);
		assert.equal(count(parameter), 9);
		assert.equal(count(description), 13);
		assert.equal(count(description + " Extra"), undefined);
		assert.equal(count("unregistered_parameter"), undefined);
	});

	it("does not apply an English character ratio to Chinese, numbers or punctuation", () => {
		const tokens = new QwenToolTokens();
		const count = (text: string) => tokens.estimate(text, () => [{ ...tool, description: text }]);
		assert.equal(count("读取指定文件内容"), 6);
		assert.equal(count("读取文件，核对内容。"), 8);
		assert.equal(count("读取HTTPServer 1234."), 9);
		assert.equal(count("0123456789"), 10);
		assert.equal(count("a".repeat(64)), 8);
	});

	it("reuses immutable entries and invalidates on same-size replacement or removal", () => {
		let reads = 0;
		const registered = {
			...tool,
			get inputSchema() {
				reads++;
				return tool.inputSchema;
			},
		};
		const tokens = new QwenToolTokens();
		assert.equal(
			tokens.estimate(description, () => [registered]),
			13
		);
		assert.equal(
			tokens.estimate(parameter, () => [registered]),
			9
		);
		const indexed = reads;
		assert.equal(
			tokens.estimate("some other message", () => [registered]),
			undefined
		);
		assert.equal(reads, indexed);
		const replacement = { ...tool, description: "Search for files." };
		assert.equal(
			tokens.estimate(description, () => [replacement]),
			undefined
		);
		assert.equal(
			tokens.estimate(replacement.description, () => [replacement]),
			4
		);
		assert.equal(
			tokens.estimate(replacement.description, () => []),
			undefined
		);
	});

	it("ignores examples and defaults, even inside a recursive schema", () => {
		const tokens = new QwenToolTokens();
		const value = "This is not a tool description.";
		const schema = {
			...tool.inputSchema,
			examples: [{ description: value }],
			default: { description: value },
			enum: [value],
		};
		Object.assign(schema, { allOf: [schema, { description: parameter }] });
		const read = () => [{ ...tool, inputSchema: schema }];
		assert.equal(tokens.estimate(value, read), undefined);
		assert.equal(tokens.estimate(parameter, read), 9);
	});

	it("falls back when the registry is unavailable, too large or invalid", () => {
		const tokens = new QwenToolTokens();
		assert.equal(
			tokens.estimate(description, () => [tool]),
			13
		);
		assert.equal(
			tokens.estimate(description, () => {
				throw new Error("Unavailable");
			}),
			undefined
		);
		assert.equal(
			tokens.estimate(description, () => Array(1025).fill(tool)),
			undefined
		);
		let failures = 0;
		const broken = {
			...tool,
			get inputSchema(): object {
				failures++;
				throw new Error("Invalid");
			},
		};
		const unavailable = () => [broken];
		assert.equal(tokens.estimate(description, unavailable), undefined);
		assert.equal(tokens.estimate(parameter, unavailable), undefined);
		assert.equal(failures, 1);
		const recovered = () => [tool];
		assert.equal(tokens.estimate(parameter, recovered), 9);
		let reads = 0;
		for (const text of ["", "ok", "x".repeat(65537)]) {
			assert.equal(
				tokens.estimate(text, () => {
					reads++;
					return [tool];
				}),
				undefined
			);
		}
		assert.equal(reads, 0);
	});
});
