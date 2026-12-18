import assert from "assert/strict";
import { policies } from "./generated/catalogPolicy.generated";
import { enrichModelWithBuiltInMetadata } from "./catalogMetadata";

const Module = require("module") as any;

function loadRoute(configValues: Record<string, unknown>) {
	const originalLoad = Module._load;
	const vscodeMock = {
		workspace: {
			getConfiguration: (section?: string) => ({
				get: (key: string, defaultValue?: unknown) => configValues[section ? section + "." + key : key] ?? defaultValue,
			}),
		},
	};
	delete require.cache[require.resolve("./utils")];
	delete require.cache[require.resolve("./route")];
	Module._load = (request: string, parent: unknown, isMain: boolean) => {
		if (request === "vscode") {
			return vscodeMock;
		}
		return originalLoad(request, parent, isMain);
	};
	try {
		return require("./route") as typeof import("./route");
	} finally {
		Module._load = originalLoad;
	}
}

describe("model routing", () => {
	it("selects a tool-capable default for every reviewed protocol profile", () => {
		const route = loadRoute({});
		for (const [id, { preferred, tools }] of Object.entries(policies)) {
			if (!tools) continue;
			const model = enrichModelWithBuiltInMetadata({ id, object: "model", created: 1, owned_by: "" });
			const result = route.resolveModelRoute(model, []);
			assert.ok(tools.includes(result.transport), id);
			assert.equal(result.transport, preferred, id);
		}
	});

	it("respects explicit model modes, supported protocols, split discovery and manual routes", () => {
		const route = loadRoute({});
		const alternate = loadRoute({ "genstudio.modelDiscoveryUrl": "https://private.invalid/v1/models" });
		const row = { id: "qwen3.8-max", object: "model", created: 1, owned_by: "" };
		assert.equal(route.resolveModelRoute({ ...row, apiMode: "openai" }, []).transport, "openai");
		assert.equal(route.resolveModelRoute({ ...row, supportedTransports: ["anthropic"] }, []).transport, "anthropic");
		for (const id of ["qwen3.6-27b", "qwen3.6-35b-a3b", "deepseek-v4.1-flash-1017"]) {
			const selected = route.resolveModelRoute({ ...row, id, apiMode: "anthropic" }, []);
			assert.equal(selected.transport, "anthropic", id);
			assert.equal(selected.source, "metadata", id);
		}
		assert.equal(alternate.resolveModelRoute(row, []).transport, "openai");
		assert.equal(alternate.resolveModelRoute({ ...row, id: "minimax-m4" }, []).transport, "openai");
		assert.equal(route.resolveModelRoute({ ...row, id: "minimax-m3" }, []).transport, "anthropic");
		assert.equal(route.resolveModelRoute(row, [{ pattern: "qwen*", transport: "anthropic" }]).transport, "anthropic");
	});
	it("selects the native Gemini API only on the intended host and honors overrides", () => {
		const cloud = loadRoute({});
		const unified = loadRoute({ "genstudio.gatewayUrl": "https://cloud.infini-ai.com/maas/v1/" });
		const custom = loadRoute({ "genstudio.gatewayUrl": "https://example.org/vendor/v1" });
		const row = { id: "gemini-3.5-flash", object: "model", created: 1, owned_by: "" };
		const native = {
			transport: "vertex",
			endpointKind: "generateContent",
			baseUrl: "https://cloud.infini-ai.com/maas/v1beta",
			source: "catalog",
		};
		assert.deepEqual(cloud.resolveModelRoute(row, []), native);
		assert.deepEqual(unified.resolveModelRoute(enrichModelWithBuiltInMetadata(row), []), native);
		assert.equal(cloud.resolveModelRoute({ ...row, apiMode: "openai" }, []).transport, "openai");
		assert.equal(cloud.resolveModelRoute({ ...row, supportedTransports: ["responses"] }, []).transport, "responses");
		assert.equal(cloud.resolveModelRoute(row, [{ pattern: row.id, transport: "anthropic" }]).transport, "anthropic");
		const override = { pattern: row.id, transport: "vertex" as const, baseUrl: "https://other.example/gateway/v1beta" };
		assert.equal(cloud.resolveModelRoute(row, [override]).baseUrl, override.baseUrl);
		assert.equal(custom.resolveModelRoute(row, [override]).baseUrl, "https://example.org/vendor/v1");
		assert.throws(() => cloud.resolveModelRoute(row, [{ ...override, baseUrl: override.baseUrl + "?key=unsafe" }]));
	});

	it("uses native protocol metadata for aliases without guessing a provider or host", () => {
		const route = loadRoute({});
		const { normalizeGenStudioModelsResponse } = require("./modelDiscovery") as typeof import("./modelDiscovery");
		const rows = normalizeGenStudioModelsResponse({
			object: "list",
			data: [
				{
					id: "custom-alias",
					object: "model",
					supported_protocols: ["generate-content"],
					protocol_capabilities: { "generate-content": { tool_calling: true } },
					baseUrl: "https://other.example",
				},
			],
		});
		assert(rows.ok);
		assert.deepEqual(route.resolveModelRoute(rows.value.models[0], []), {
			transport: "vertex",
			endpointKind: "generateContent",
			baseUrl: "https://cloud.infini-ai.com/maas/v1beta",
			source: "metadata",
		});
	});
	it("keeps cloud GPT route preferences scoped to eligible IDs, endpoints and protocol declarations", () => {
		const cloud = loadRoute({});
		const split = loadRoute({ "genstudio.modelDiscoveryUrl": "https://private.invalid/v1/models" });
		for (const variant of ["sol", "terra", "luna"]) {
			const id = `gpt-5.6-${variant}`;
			const row = { id, object: "model", created: 1, owned_by: "" };
			assert.equal(cloud.resolveModelRoute(row, []).transport, "responses");
			assert.equal(cloud.resolveModelRoute({ ...row, apiMode: "openai" }, []).transport, "openai");
			assert.equal(cloud.resolveModelRoute({ ...row, supportedTransports: ["anthropic"] }, []).transport, "anthropic");
			assert.equal(split.resolveModelRoute(row, []).transport, "openai");
			for (const other of [id + "-preview", "custom/" + id, id.toUpperCase()]) {
				assert.equal(cloud.resolveModelRoute({ ...row, id: other }, []).transport, "openai");
			}
		}
	});

	it("uses a single deployment root even if a legacy route named another host", () => {
		const route = loadRoute({
			"genstudio.gatewayUrl": "https://private.example/gateway/v1",
			"genstudio.baseUrl": "https://legacy.example/v1",
		});
		const row = { id: "any-id", object: "model", created: 1, owned_by: "" };
		const result = route.resolveModelRoute(row, [
			{ pattern: "*", transport: "responses", baseUrl: "https://unrelated.example/v1" },
		]);
		assert.equal(result.baseUrl, "https://private.example/gateway/v1");
		assert.equal(result.transport, "responses");
		assert.equal(result.source, "user");
	});
	it("keeps unlisted models on the default route unless the user or endpoint selects Responses", () => {
		const route = loadRoute({});
		const model = { id: "example-reasoner", object: "model", created: 1, owned_by: "" };
		assert.equal(route.resolveModelRoute(model, []).transport, "openai");
		assert.equal(
			route.resolveModelRoute(model, [{ pattern: model.id, transport: "responses" }]).transport,
			"responses"
		);
		assert.equal(route.resolveModelRoute({ ...model, supportedTransports: ["responses"] }, []).transport, "responses");
	});
	it("prefers Messages for configured GLM IDs without overriding user routes or crossing gateways", () => {
		const route = loadRoute({});
		const local = loadRoute({ "genstudio.gatewayUrl": "https://private.invalid/maas" });
		const split = loadRoute({
			"genstudio.baseUrl": "https://example.org/v1",
			"genstudio.anthropic.baseUrl": "https://second.example.org",
		});
		for (const id of ["glm-5.3", "glm-5.4"]) {
			const model = { id, object: "model", created: 1, owned_by: "infini" };
			assert.equal(route.resolveModelRoute(model, []).transport, "anthropic");
			assert.equal(route.resolveModelRoute(model, [{ pattern: id, transport: "openai" }]).transport, "openai");
			assert.equal(route.resolveModelRoute({ ...model, apiMode: "openai" }, []).transport, "openai");
			assert.equal(split.resolveModelRoute(model, []).transport, "openai");
			assert.equal(local.resolveModelRoute(model, []).transport, "openai");
			assert.equal(route.resolveModelRoute({ ...model, id: id + "-preview" }, []).transport, "openai");
		}
	});
	it("prefers OpenAI-compatible routing for DeepSeek V4 defaults even when catalog metadata says Anthropic", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const { enrichModelWithBuiltInMetadata } = require("./catalogMetadata") as typeof import("./catalogMetadata");

		const result = route.resolveModelRoute(
			enrichModelWithBuiltInMetadata({ id: "deepseek-v4-pro", object: "model", created: 1, owned_by: "infini" }),
			[]
		);

		assert.equal(result.transport, "openai");
		assert.equal(result.endpointKind, "chat.completions");
		assert.equal(result.baseUrl, "https://openai.example/v1");
		assert.equal(result.source, "catalog");
	});

	it("routes GLM catalog models like the bundled OpenClaw Z.AI provider", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const { enrichModelWithBuiltInMetadata } = require("./catalogMetadata") as typeof import("./catalogMetadata");

		const result = route.resolveModelRoute(
			enrichModelWithBuiltInMetadata({ id: "glm-5.1", object: "model", created: 1, owned_by: "infini" }),
			[]
		);

		assert.equal(result.transport, "openai");
		assert.equal(result.endpointKind, "chat.completions");
		assert.equal(result.baseUrl, "https://openai.example/v1");
		assert.equal(result.source, "metadata");
	});

	it("prefers OpenAI-compatible routing for Kimi K2 defaults even when catalog metadata says Anthropic", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const { enrichModelWithBuiltInMetadata } = require("./catalogMetadata") as typeof import("./catalogMetadata");

		const result = route.resolveModelRoute(
			enrichModelWithBuiltInMetadata({ id: "kimi-k2.6", object: "model", created: 1, owned_by: "infini" }),
			[]
		);

		assert.equal(result.transport, "openai");
		assert.equal(result.endpointKind, "chat.completions");
		assert.equal(result.baseUrl, "https://openai.example/v1");
		assert.equal(result.source, "catalog");
	});

	it("prefers OpenAI-compatible routing for Kimi K3", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const { enrichModelWithBuiltInMetadata } = require("./catalogMetadata") as typeof import("./catalogMetadata");

		const result = route.resolveModelRoute(
			enrichModelWithBuiltInMetadata({ id: "kimi-k3", object: "model", created: 1, owned_by: "infini" }),
			[]
		);

		assert.equal(result.transport, "openai");
		assert.equal(result.endpointKind, "chat.completions");
		assert.equal(result.baseUrl, "https://openai.example/v1");
		assert.equal(result.source, "catalog");
	});

	it("uses Chat Completions for K3.1 Pro and Flash 1214 unless the user chose another protocol", () => {
		const route = loadRoute({});
		for (const id of ["kimi-k3.1-pro", "deepseek-v4.1-flash-1214"]) {
			const model = { id, object: "model", created: 1, owned_by: "infini", apiMode: "anthropic" } as const;
			assert.equal(route.resolveModelRoute(model, []).endpointKind, "chat.completions");
			const override = route.resolveModelRoute(model, [{ pattern: id, transport: "anthropic" }]);
			assert.equal(override.transport, "anthropic");
			assert.equal(override.source, "user");
		}
	});

	it("prefers OpenAI-compatible routing for MiMo defaults even when catalog metadata says Anthropic", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const { enrichModelWithBuiltInMetadata } = require("./catalogMetadata") as typeof import("./catalogMetadata");

		const result = route.resolveModelRoute(
			enrichModelWithBuiltInMetadata({ id: "mimo-v2.5-pro", object: "model", created: 1, owned_by: "infini" }),
			[]
		);

		assert.equal(result.transport, "openai");
		assert.equal(result.endpointKind, "chat.completions");
		assert.equal(result.baseUrl, "https://openai.example/v1");
		assert.equal(result.source, "catalog");
	});

	it("still lets user route overrides send Kimi K2 through Anthropic Messages", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const { enrichModelWithBuiltInMetadata } = require("./catalogMetadata") as typeof import("./catalogMetadata");

		const result = route.resolveModelRoute(
			enrichModelWithBuiltInMetadata({ id: "kimi-k2.6", object: "model", created: 1, owned_by: "infini" }),
			[{ pattern: "kimi-k2.6", transport: "anthropic" }]
		);

		assert.equal(result.transport, "anthropic");
		assert.equal(result.endpointKind, "messages");
		assert.equal(result.baseUrl, "https://anthropic.example");
		assert.equal(result.source, "user");
	});

	it("matches wildcard route overrides before metadata", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});

		const result = route.resolveModelRoute(
			{ id: "claude-test", object: "model", created: 1, owned_by: "infini", apiMode: "openai" },
			[{ pattern: "claude-*", transport: "anthropic", baseUrl: "https://override.example" }]
		);

		assert.equal(result.transport, "anthropic");
		assert.equal(result.endpointKind, "messages");
		assert.equal(result.baseUrl, "https://override.example");
		assert.equal(result.source, "user");
	});

	it("matches exact route overrides before catalog metadata", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const { enrichModelWithBuiltInMetadata } = require("./catalogMetadata") as typeof import("./catalogMetadata");

		const result = route.resolveModelRoute(
			enrichModelWithBuiltInMetadata({ id: "deepseek-v4-pro", object: "model", created: 1, owned_by: "infini" }),
			[{ pattern: "deepseek-v4-pro", transport: "openai" }]
		);

		assert.equal(result.transport, "openai");
		assert.equal(result.endpointKind, "chat.completions");
		assert.equal(result.source, "user");
	});

	it("falls back to OpenAI-compatible routing", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
		});

		const result = route.resolveModelRoute({ id: "generic-chat", object: "model", created: 1, owned_by: "infini" }, []);

		assert.equal(result.transport, "openai");
		assert.equal(result.endpointKind, "chat.completions");
		assert.equal(result.baseUrl, "https://openai.example/v1");
	});

	it("uses the unified default endpoints", () => {
		const route = loadRoute({});

		const openai = route.resolveModelRoute({ id: "generic-chat", object: "model", created: 1, owned_by: "infini" }, []);
		const anthropic = route.resolveModelRoute(
			{ id: "claude-test", object: "model", created: 1, owned_by: "infini", apiMode: "anthropic" },
			[]
		);
		const vertex = route.resolveModelRoute(
			{ id: "gemini-test", object: "model", created: 1, owned_by: "infini", apiMode: "vertex" },
			[]
		);

		assert.equal(openai.baseUrl, "https://cloud.infini-ai.com/maas/v1");
		assert.equal(anthropic.baseUrl, "https://cloud.infini-ai.com/maas");
		assert.equal(vertex.baseUrl, "https://cloud.infini-ai.com/maas/v1beta");
	});

	it("parses only valid user route configs", () => {
		const route = loadRoute({});
		assert.deepEqual(
			route.parseModelRouteConfigs([
				{ pattern: "claude-*", transport: "anthropic" },
				{ pattern: "", transport: "openai" },
				{ pattern: "bad", transport: "unknown" },
			]),
			[{ pattern: "claude-*", transport: "anthropic", baseUrl: undefined }]
		);
	});

	it("counts valid and exact route overrides", () => {
		const route = loadRoute({});

		assert.deepEqual(
			route.countModelRouteOverrides([
				{ pattern: "mimo-v2-pro", transport: "openai" },
				{ pattern: "mimo-*", transport: "anthropic" },
				{ pattern: "*", transport: "openai" },
				{ pattern: "bad", transport: "unknown" },
			]),
			{ routeConfigCount: 3, exactModelRouteOverrideCount: 1 }
		);
	});

	it("creates an exact model route override", () => {
		const route = loadRoute({});

		assert.deepEqual(route.setExactModelRouteOverride([], "mimo-v2-pro", "openai"), [
			{ pattern: "mimo-v2-pro", transport: "openai" },
		]);
	});

	it("updates and deduplicates exact model route overrides", () => {
		const route = loadRoute({});

		assert.deepEqual(
			route.setExactModelRouteOverride(
				[
					{ pattern: "mimo-v2-pro", transport: "anthropic", baseUrl: "https://anthropic.example" },
					{ pattern: "mimo-v2-pro", transport: "openai" },
					{ pattern: "kimi-*", transport: "anthropic" },
				],
				"mimo-v2-pro",
				"openai"
			),
			[
				{ pattern: "mimo-v2-pro", transport: "openai" },
				{ pattern: "kimi-*", transport: "anthropic" },
			]
		);
	});

	it("inserts exact overrides before broader matching wildcards", () => {
		const route = loadRoute({});

		assert.deepEqual(
			route.setExactModelRouteOverride(
				[
					{ pattern: "deepseek-v4-*", transport: "anthropic" },
					{ pattern: "mimo-*", transport: "openai" },
				],
				"mimo-v2-pro",
				"anthropic"
			),
			[
				{ pattern: "deepseek-v4-*", transport: "anthropic" },
				{ pattern: "mimo-v2-pro", transport: "anthropic" },
				{ pattern: "mimo-*", transport: "openai" },
			]
		);
	});

	it("preserves unrelated manual route entries", () => {
		const route = loadRoute({});
		const invalid = { pattern: "manual", transport: "custom", note: "keep me" };

		assert.deepEqual(route.setExactModelRouteOverride([invalid], "mimo-v2-pro", "openai"), [
			invalid,
			{ pattern: "mimo-v2-pro", transport: "openai" },
		]);
	});

	it("resets exact overrides without removing wildcard behavior", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const routes = route.resetExactModelRouteOverride(
			[
				{ pattern: "mimo-v2-pro", transport: "anthropic" },
				{ pattern: "mimo-*", transport: "openai" },
			],
			"mimo-v2-pro"
		);

		assert.deepEqual(routes, [{ pattern: "mimo-*", transport: "openai" }]);
		const result = route.resolveModelRoute(
			{ id: "mimo-v2-pro", object: "model", created: 1, owned_by: "infini", apiMode: "anthropic" },
			route.parseModelRouteConfigs(routes)
		);
		assert.equal(result.transport, "openai");
		assert.equal(result.source, "user");
	});

	it("returns DeepSeek V4 catalog models to the safer OpenAI-compatible default after exact reset", () => {
		const route = loadRoute({
			"genstudio.baseUrl": "https://openai.example/v1",
			"genstudio.anthropic.baseUrl": "https://anthropic.example",
		});
		const { enrichModelWithBuiltInMetadata } = require("./catalogMetadata") as typeof import("./catalogMetadata");
		const routes = route.resetExactModelRouteOverride(
			[{ pattern: "deepseek-v4-pro", transport: "openai" }],
			"deepseek-v4-pro"
		);

		const result = route.resolveModelRoute(
			enrichModelWithBuiltInMetadata({ id: "deepseek-v4-pro", object: "model", created: 1, owned_by: "infini" }),
			route.parseModelRouteConfigs(routes)
		);

		assert.equal(result.transport, "openai");
		assert.equal(result.source, "catalog");
	});
});
