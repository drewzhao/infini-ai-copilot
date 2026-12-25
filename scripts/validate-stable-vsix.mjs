#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Reuse the packaging tool's ZIP/XML readers. Never extract or execute the VSIX.
import { readZip } from "@vscode/vsce/out/zip.js";
import { parseXmlManifest } from "@vscode/vsce/out/xml.js";
import { manifestViolations, runtimeViolations } from "./stable-api-policy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const expected = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

export async function checkPackage(files) {
	const manifest = JSON.parse(files.get("extension/package.json")?.toString("utf8") ?? "null");
	assert.ok(manifest, "Missing extension/package.json");
	assert.deepEqual(manifestViolations(manifest), [], "Disallowed manifest declarations");
	for (const field of ["name", "publisher", "version", "main", "engines"]) {
		assert.deepEqual(manifest[field], expected[field], `Packaged ${field} differs from package.json`);
	}
	assert.ok(files.has(path.posix.join("extension", manifest.main).toLowerCase()), "Missing extension entry point");

	const xml = files.get("extension.vsixmanifest");
	assert.ok(xml, "Missing extension.vsixmanifest");
	const { PackageManifest } = await parseXmlManifest(xml.toString("utf8"));
	const metadata = PackageManifest.Metadata[0];
	const identity = metadata.Identity[0].$;
	assert.equal(identity.Id, expected.name);
	assert.equal(identity.Publisher, expected.publisher);
	assert.equal(identity.Version, expected.version);
	for (const { $: property } of metadata.Properties[0].Property) {
		if (property.Id === "Microsoft.VisualStudio.Code.EnabledApiProposals") {
			assert.equal(property.Value, "", "VSIX declares proposed APIs");
		}
	}

	const violations = [];
	const runtime = [];
	for (const [file, data] of files) {
		if (/^extension\/(?:src|scripts|test|node_modules)\/|\.(?:ts|map|test\.js)$/.test(file)) {
			violations.push(`Unexpected development file: ${file}`);
		}
		if (/\.[cm]?js$/.test(file)) {
			runtime.push(file);
			violations.push(...runtimeViolations(file, data.toString("utf8")));
		}
	}
	assert.equal(violations.length, 0, violations.join("\n"));
	return runtime;
}

async function main() {
	const file = process.argv[2] ?? path.join(root, `genstudio-copilot-${expected.version}.vsix`);
	const runtime = await checkPackage(await readZip(file, () => true));
	// tsc emits one JS file per source. Reject stale modules and incomplete builds.
	const modules = readdirSync(path.join(root, "src"), { recursive: true })
		.filter((name) => name.endsWith(".ts") && !/\.(?:test|d)\.ts$/.test(name))
		.map((name) => "extension/out/" + name.replaceAll("\\", "/").toLowerCase().replace(/\.ts$/, ".js"));
	assert.deepEqual(runtime.sort(), modules.sort(), "Packaged JS modules differ from runtime sources");
	console.log(`PASS ${file}: checked both manifests and ${runtime.length} JS files. Existing thinking probe remains provisional.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
