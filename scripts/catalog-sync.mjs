#!/usr/bin/env node
// Compile only the public model profiles checked into this repository.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { buildTsOutput } from "./normalize-genstudio-catalog.mjs";

const carriers = new Map([
	["openai", "reasoning_content"],
	["anthropic", "anthropic_thinking_block"],
	["responses", "responses_output"],
]);
const positive = (n) => Number.isSafeInteger(n) && n > 0;

function record(value, keys) {
	assert(value && typeof value === "object" && !Array.isArray(value), "Expected an object");
	if (keys) assert(Object.keys(value).every((k) => keys.includes(k)), "Unknown profile field");
}

export function renderPolicy(source) {
	record(source, ["schemaVersion", "models"]);
	assert.equal(source.schemaVersion, 1);
	record(source.models);
	assert(Object.keys(source.models).length, "Empty profiles");
	for (const [id, model] of Object.entries(source.models)) {
		assert.match(id, /^[a-z0-9][a-z0-9._-]{1,79}$/);
		assert(!Object.hasOwn(Object.prototype, id), "Reserved model ID");
		record(model, ["context", "output", "tools", "preferred", "replay"]);
		const { context, output, tools, preferred, replay } = model;
		assert(positive(context), "Invalid context");
		if (output !== undefined) assert(positive(output) && output < context, "Invalid output limit");
		if (tools !== undefined) {
			assert(Array.isArray(tools) && tools.length && new Set(tools).size === tools.length, "Invalid tools");
			assert(tools.every((transport) => carriers.has(transport)), "Unknown transport");
		}
		if (preferred !== undefined) assert(tools?.includes(preferred), "Missing preferred transport");
		if (replay !== undefined) {
			record(replay, ["transport", "carrier", "scope"]);
			assert(tools?.includes(replay.transport), "Missing replay transport");
			assert.equal(replay.carrier, carriers.get(replay.transport), "Wrong replay carrier");
			assert.equal(replay.scope, "all-assistant-messages");
		}
	}

	return `// Generated from config/model-profiles.json by scripts/catalog-sync.mjs.
import type { ModelTransport } from "../types";
import type { ReplayCarrier, ReplayScope } from "../reasoningDialect";

export interface CatalogPolicy {
	readonly context: number;
	readonly output?: number;
	readonly preferred?: ModelTransport;
	readonly tools?: readonly ModelTransport[];
	readonly replay?: { readonly transport: ModelTransport; readonly carrier: ReplayCarrier; readonly scope: ReplayScope };
}

export const policies: Readonly<Record<string, CatalogPolicy>> = {
${Object.entries(source.models)
	.map(([id, data]) => "\t" + JSON.stringify(id) + ": " + JSON.stringify(data) + ",")
	.join("\n")}
};

export function catalogPolicy(id: string): CatalogPolicy | undefined {
	return Object.hasOwn(policies, id) ? policies[id] : undefined;
}
`;
}

async function readJson(path) {
	return JSON.parse(await readFile(path, "utf8"));
}

async function main() {
	const { values } = parseArgs({ options: { check: { type: "boolean" } } });
	const output = [
		["src/generated/catalogPolicy.generated.ts", renderPolicy(await readJson("config/model-profiles.json"))],
		[
			"src/generated/genstudioCatalogMetadata.generated.ts",
			buildTsOutput(await readJson("reports/genstudio-model-metadata.generated.json")),
		],
	];
	for (const [path, expected] of output) {
		if (values.check) assert((await readFile(path, "utf8")) === expected, `Stale ${path}. Run npm run catalog:sync`);
		else await writeFile(path, expected);
	}
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
