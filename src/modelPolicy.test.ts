import assert from "assert/strict";
import { enrichModelForDeployment, enrichModelWithBuiltInMetadata } from "./catalogMetadata";
import { resolveModelPolicy, resolveReplayControls, type PolicySettings } from "./modelPolicy";
import { normalizeGenStudioModelsResponse } from "./modelDiscovery";
import { DEFAULT_DISABLE_THINKING_PATTERNS, DEFAULT_ENABLE_THINKING_ROUND_TRIP_PATTERNS } from "./thinkingMode";
import { DEFAULT_TOOL_CALLING_MODEL_PATTERNS } from "./modelCapabilities";
import { policies } from "./generated/catalogPolicy.generated";
import type { GenStudioModelInfo, ModelRoute } from "./types";

const settings: PolicySettings = {
	tools: { verifiedPatterns: DEFAULT_TOOL_CALLING_MODEL_PATTERNS },
	images: {},
	explicitDisable: false,
	disabled: DEFAULT_DISABLE_THINKING_PATTERNS,
	enabledReplay: DEFAULT_ENABLE_THINKING_ROUND_TRIP_PATTERNS,
};
function raw(id: string): GenStudioModelInfo {
	return { id, object: "model", owned_by: "infini", created: 1 };
}
const chat: ModelRoute = {
	transport: "openai",
	endpointKind: "chat.completions",
	baseUrl: "https://cloud.infini-ai.com/maas/v1",
	source: "catalog",
};
const messages: ModelRoute = {
	transport: "anthropic",
	endpointKind: "messages",
	baseUrl: "https://cloud.infini-ai.com/maas",
	source: "catalog",
};

const responses: ModelRoute = { ...chat, transport: "responses", endpointKind: "responses" };
const routeFor = { anthropic: messages, openai: chat, responses };

describe("Model policy", () => {
	for (const [id, { replay }] of Object.entries(policies)) {
		if (!replay) continue;
		const { transport } = replay;
		assert(transport !== "vertex");
		it(id + " advertises only the accepted pair and honors explicit choices", () => {
			const m = raw(id),
				route = routeFor[transport];
			const policy = resolveModelPolicy(m, enrichModelWithBuiltInMetadata(m), route, settings);
			assert.ok(policy.hasReplayProfile);
			assert.equal(policy.profile.replayScope, "all-assistant-messages");
			assert.equal(policy.profile.replayCarrier, replay.carrier);
			assert.equal(resolveReplayControls(policy).enabled, true);
			if (policy.profile.canDisableThinking) {
				assert.equal(resolveReplayControls(policy, "disabled").enabled, false);
				assert.equal(
					resolveReplayControls({ ...policy, settings: { ...settings, explicitDisable: true } }).enabled,
					false
				);
			}
			const custom = resolveModelPolicy(
				m,
				m,
				{ ...route, source: "user", baseUrl: "https://another.invalid" },
				settings
			);
			assert.equal(custom.hasReplayProfile, false);
			assert.equal(custom.protocolSource, "user");
			assert.equal(resolveModelPolicy(m, m, route === messages ? chat : messages, settings).hasReplayProfile, false);
			assert.equal(resolveModelPolicy(m, { ...m, id: id + "-new" }, route, settings).hasReplayProfile, false);
		});
	}
	it("does not extend reviewed tools to other protocols using legacy model-wide defaults", () => {
		for (const [id, { tools }] of Object.entries(policies)) {
			if (!tools) continue;
			const m = raw(id);
			const app = enrichModelWithBuiltInMetadata(m);
			for (const route of Object.values(routeFor)) {
				const p = resolveModelPolicy(m, app, route, settings);
				assert.equal(p.tools.enabled, tools.includes(route.transport), id + "/" + route.transport);
				assert.equal(p.toolsOrigin, p.tools.enabled ? "catalog" : "unknown");
			}
		}
		const m = raw("glm-5.3");
		const live = { ...m, capabilities: { toolCalling: true } };
		assert.equal(resolveModelPolicy(live, live, responses, settings).toolsOrigin, "api");
		const forced = { ...settings, tools: { ...settings.tools, enablePatterns: [m.id] } };
		assert.equal(resolveModelPolicy(m, m, responses, forced).toolsOrigin, "user-enabled");
	});

	it("keeps reviewed protocol tools separate from extension replay and other deployments", () => {
		const m = raw("qwen3.8-max");
		const app = enrichModelWithBuiltInMetadata(m);
		const p = resolveModelPolicy(m, app, responses, settings);
		assert.equal(p.tools.enabled, true);
		assert.equal(p.toolsOrigin, "catalog");
		assert.equal(p.hasReplayProfile, false);
		assert.equal(resolveModelPolicy(m, app, chat, settings).tools.enabled, false);
		assert.equal(
			resolveModelPolicy(m, app, { ...responses, baseUrl: "https://private.invalid/v1" }, settings).tools.enabled,
			false
		);
		assert.equal(
			resolveModelPolicy(m, app, responses, { ...settings, tools: { disablePatterns: [m.id] } }).tools.enabled,
			false
		);
		assert.equal(p.profile.replayCarrier, "responses_output");
		assert.equal(resolveReplayControls(p).enabled, true);
		assert.equal(resolveModelPolicy(m, app, messages, settings).tools.enabled, false);
	});

	it("honors per-protocol declarations ahead of built-in profiles, generic flags and model family", () => {
		const m: GenStudioModelInfo = {
			...raw("glm-5.4"),
			model_type: "多模态模型",
			supportedTransports: ["anthropic", "responses"],
			protocolCapabilities: {
				anthropic: { toolCalling: false, imageInput: false, reasoning: false },
				responses: { toolCalling: true, imageInput: true, reasoning: true },
			},
			capabilities: { toolCalling: true, imageInput: true },
		};
		const model = enrichModelWithBuiltInMetadata(m);
		const a = resolveModelPolicy(m, model, messages, settings);
		assert.equal(a.toolsOrigin, "api-protocol");
		assert.equal(a.imageOrigin, "api-protocol");
		assert.equal(a.tools.enabled, false);
		assert.equal(a.imageInput, false);
		assert.equal(a.hasReplayProfile, false);
		assert.equal(a.reasoningSupported, false);
		assert.equal(resolveReplayControls(a, "enabled").enabled, false);
		const b = resolveModelPolicy(m, model, responses, settings);
		assert.equal(b.toolsOrigin, "api-protocol");
		assert.equal(b.imageOrigin, "api-protocol");
		assert.equal(b.tools.enabled, true);
		assert.equal(b.imageInput, true);
		assert.equal(b.reasoningSupported, true);
		const c = resolveModelPolicy(m, model, responses, {
			...settings,
			tools: { disablePatterns: [model.id] },
			images: { disablePatterns: [model.id] },
		});
		assert.equal(c.toolsOrigin, "user-disabled");
		assert.equal(c.imageOrigin, "user-disabled");
	});

	it("does not treat a missing protocol in a partial declaration as disabled", () => {
		const m: GenStudioModelInfo = {
			...raw("qwen3.8-max"),
			supportedTransports: ["anthropic"],
			protocolCapabilities: { anthropic: { toolCalling: false, reasoning: false } },
		};
		const policy = resolveModelPolicy(m, enrichModelWithBuiltInMetadata(m), { ...responses, source: "user" }, settings);
		assert.equal(policy.tools.enabled, true);
		assert.equal(policy.toolsOrigin, "catalog");
		assert.equal(policy.reasoningSupported, undefined);
		assert.equal(resolveReplayControls(policy).enabled, true);
		assert.equal(policy.protocolSource, "user");
	});

	it("marks broad multimodal inference and unknown ability independently", () => {
		const m: GenStudioModelInfo = { ...raw("example"), model_type: "多模态模型", supportedTransports: ["responses"] };
		const inferred = resolveModelPolicy(m, m, responses, settings);
		assert.equal(inferred.imageOrigin, "inferred");
		assert.equal(inferred.imageInput, true);
		assert.equal(inferred.toolsOrigin, "unknown");
		assert.equal(inferred.reasoningSupported, undefined);
		const live = { ...m, supports_image_in: false };
		const declared = resolveModelPolicy(live, live, responses, settings);
		assert.equal(declared.imageOrigin, "api");
		assert.equal(declared.imageInput, false);
	});

	it("never uses public context, model or tool evidence on a different service", () => {
		const route = { ...chat, baseUrl: "https://example.invalid/v1" };
		const m = raw("kimi-k2.6");
		const local = enrichModelForDeployment(m, false);
		assert.equal(local.apiMode, undefined);
		assert.equal(local.context_length, undefined);
		assert.equal(local.capabilities, undefined);
		const publicInfo = enrichModelForDeployment(m, true);
		assert.equal(publicInfo.capabilities?.toolCalling, true);
		const config = { ...settings, tools: { verifiedPatterns: [m.id] }, images: { verifiedPatterns: [m.id] } };
		for (const row of [local, publicInfo]) {
			const result = resolveModelPolicy(m, row, route, config);
			assert.equal(result.toolsOrigin, "unknown");
			assert.equal(result.imageOrigin, "unknown");
			assert.equal(result.contextSource, "fallback");
			assert.equal(result.outputSource, "fallback");
		}
		const current = { ...m, protocolCapabilities: { openai: { toolCalling: true } } };
		const p = resolveModelPolicy(current, enrichModelForDeployment(current, false), route, config);
		assert.equal(p.tools.enabled, true);
		assert.equal(p.toolsOrigin, "api-protocol");
		assert.equal(p.hasReplayProfile, false);
	});

	it("preserves live limits, explicit disable and catalog fallback provenance independently", () => {
		const m = { ...raw("glm-5.2"), context_length: 900000, capabilities: { toolCalling: false }, vision: true };
		const p = resolveModelPolicy(m, enrichModelWithBuiltInMetadata(m), chat, {
			...settings,
			images: { disablePatterns: [m.id] },
		});
		assert.equal(p.contextLength, 900000);
		assert.equal(p.contextSource, "api");
		assert.equal(p.outputSource, "catalog");
		assert.equal(p.providerMaxOutput, 131072);
		assert.equal(p.budget.maxOutputTokens, 32768);
		assert.equal(p.imageSource, "user-disabled");
		assert.equal(p.imageInput, false);
		assert.deepEqual(p.tools, { source: "api", enabled: false });
	});
	it("does not infer images or tools from a name, or trust a discovery-supplied credential destination", () => {
		const result = normalizeGenStudioModelsResponse({
			object: "list",
			data: [{ ...raw("new-vision"), baseUrl: "https://untrusted.invalid" }],
		});
		assert.ok(result.ok);
		const m = result.value.models[0];
		assert.equal(m.baseUrl, undefined);
		const p = resolveModelPolicy(m, enrichModelWithBuiltInMetadata(m), chat, settings);
		assert.equal(p.tools.source, "unknown");
		assert.equal(p.imageSource, "unknown");
		assert.equal(p.imageInput, false);
		assert.equal(p.contextSource, "fallback");
		assert.equal(p.outputSource, "fallback");
	});
});
