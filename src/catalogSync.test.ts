import assert from "assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { catalogPolicy } from "./generated/catalogPolicy.generated";

const script = join(__dirname, "..", "scripts", "catalog-sync.mjs");
const replay = { transport: "openai", carrier: "reasoning_content", scope: "all-assistant-messages" };
const model = { context: 16384, output: 4096, tools: ["openai"], preferred: "openai", replay };
const profiles = { schemaVersion: 1, models: { example: model } };

describe("public runtime profiles", () => {
	it("reproduces both catalogs offline", () => {
		execFileSync(process.execPath, [script, "--check"], { cwd: join(__dirname, "..") });
		assert.equal(catalogPolicy("constructor"), undefined);
	});

	it("permits only runtime settings on every level", async () => {
		const { renderPolicy } = await import(pathToFileURL(script).href);
		assert.match(renderPolicy(profiles), /"example"/);
		for (const extra of [{ notes: "not a setting" }, { baseUrl: "https://other.invalid" }, { timestamp: 1 }]) {
			assert.throws(() => renderPolicy({ ...profiles, ...extra }));
			assert.throws(() => renderPolicy({ ...profiles, models: { example: { ...model, ...extra } } }));
			assert.throws(() =>
				renderPolicy({ ...profiles, models: { example: { ...model, replay: { ...replay, ...extra } } } })
			);
		}
	});

	it("rejects unsupported versions, patterns, invalid budgets and inconsistent protocol settings", async () => {
		const { renderPolicy } = await import(pathToFileURL(script).href);
		assert.throws(() => renderPolicy({ ...profiles, schemaVersion: 2 }));
		for (const name of ["*", "constructor", "__proto__", "Example", "a/b"]) {
			assert.throws(() => renderPolicy({ ...profiles, models: { [name]: model } }));
		}
		for (const change of [
			{ context: 0 },
			{ output: model.context },
			{ output: -1 },
			{ output: 1.5 },
			{ tools: ["openai", "openai"] },
			{ tools: ["unknown"] },
			{ tools: [] },
			{ preferred: "responses" },
			{ replay: { ...replay, carrier: "responses_output" } },
			{ replay: { ...replay, scope: "all" } },
			{ replay: { ...replay, transport: "anthropic", carrier: "anthropic_thinking_block" } },
		]) {
			assert.throws(() => renderPolicy({ ...profiles, models: { example: { ...model, ...change } } }));
		}
	});
});
