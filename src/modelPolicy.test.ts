import assert from "assert/strict";
import { enrichModelWithBuiltInMetadata } from "./catalogMetadata";
import { resolveModelPolicy, resolveReplayControls, type PolicySettings } from "./modelPolicy";
import { normalizeGenStudioModelsResponse } from "./modelDiscovery";
import { DEFAULT_DISABLE_THINKING_PATTERNS, DEFAULT_ENABLE_THINKING_ROUND_TRIP_PATTERNS } from "./thinkingMode";
import { replayBaseline } from "./verifiedReplay";
import type { GenStudioModelInfo, ModelRoute } from "./types";

const settings: PolicySettings = {
	tools: {},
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

describe("Model policy", () => {
	for (const [id, protocol] of Object.entries(replayBaseline.routes)) {
		it(id + " advertises only the accepted pair and honors explicit choices", () => {
			const m = raw(id),
				route = protocol === "anthropic" ? messages : chat;
			const policy = resolveModelPolicy(m, enrichModelWithBuiltInMetadata(m), route, settings);
			assert.ok(policy.verified);
			assert.equal(policy.profile.replayScope, "all-assistant-messages");
			assert.equal(
				policy.profile.replayCarrier,
				protocol === "anthropic" ? "anthropic_thinking_block" : "reasoning_content"
			);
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
			assert.equal(custom.verified, false);
			assert.equal(custom.protocolSource, "user");
			assert.equal(resolveModelPolicy(m, m, route === messages ? chat : messages, settings).verified, false);
			assert.equal(resolveModelPolicy(m, { ...m, id: id + "-new" }, route, settings).verified, false);
		});
	}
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
