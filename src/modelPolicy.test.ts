import assert from "assert/strict";
import { enrichModelForDeployment, enrichModelWithBuiltInMetadata } from "./catalogMetadata";
import { recommendedThinking, resolveModelPolicy, resolveReplayControls, type PolicySettings } from "./modelPolicy";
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
	it("uses the decimal Qwen4-Max window and independent mode ceilings without rewriting discovery", () => {
		for (const context_length of [1000000, 1048576]) {
			const live = { ...raw("qwen4-max"), context_length, max_output_length: 262144 };
			const policy = resolveModelPolicy(live, enrichModelWithBuiltInMetadata(live), chat, settings);
			assert.equal(live.context_length, context_length);
			assert.equal(policy.contextLength, 1000000);
			assert.equal(policy.contextSource, context_length === 1000000 ? "api" : "catalog");
			assert.deepEqual(policy.budget, { maxInputTokens: 967232, maxOutputTokens: 32768 });
			assert.deepEqual(policy.qwenLimits, {
				thinking: { input: 983616, output: 262144 },
				nonThinking: { input: 991808, output: 131072 },
			});
			assert.equal(policy.dynamicChatOutputLimit, 262144);
		}
	});

	it("only expands replies on confirmed Qwen4-Max cloud Chat requests", () => {
		const live = { ...raw("qwen4-max"), context_length: 1048576, max_output_length: 262144 };
		const resolve = (row = live, route = chat) => resolveModelPolicy(row, row, route, settings);
		assert.equal(resolve({ ...live, max_output_length: 98304 }).dynamicChatOutputLimit, 98304);
		assert.equal(resolve({ ...live, max_output_length: 524288 }).dynamicChatOutputLimit, 262144);
		assert.equal(resolve({ ...live, context_length: 262144 }).dynamicChatOutputLimit, 65536);
		assert.equal(resolve({ ...live, max_output_length: 32768 }).dynamicChatOutputLimit, undefined);
		for (const untouched of [
			resolve({ ...live, id: "qwen4-max-private" }),
			resolve(live, messages),
			resolve(live, responses),
			resolve(live, { ...chat, baseUrl: "https://other.invalid/v1" }),
			resolveModelPolicy(live, live, chat, settings, false),
		]) {
			assert.equal(untouched.dynamicChatOutputLimit, undefined);
			assert.equal(untouched.qwenLimits, undefined);
			assert.equal(untouched.contextLength, live.context_length);
			assert.deepEqual(untouched.budget, { maxInputTokens: 1015808, maxOutputTokens: 32768 });
		}
		// The catalog can fill gaps, but it cannot opt a request into expansion.
		for (const missing of ["context_length", "max_output_length"] as const) {
			const policy = resolveModelPolicy({ ...live, [missing]: undefined }, live, chat, settings);
			assert.equal(policy.dynamicChatOutputLimit, undefined);
		}
		for (const mismatch of [{ context_length: 1000000 }, { max_output_length: 262145 }, { id: "other" }]) {
			assert.equal(
				resolveModelPolicy({ ...live, ...mismatch }, live, chat, settings).dynamicChatOutputLimit,
				undefined
			);
		}
	});

	it("preserves smaller live Qwen limits when enriched metadata disagrees", () => {
		const live = { ...raw("qwen4-max"), context_length: 131072, max_output_length: 8192 };
		const catalog = { ...live, context_length: 1048576, max_output_length: 262144 };
		const policy = resolveModelPolicy(live, catalog, chat, settings);
		assert.equal(policy.contextLength, 131072);
		assert.equal(policy.providerMaxOutput, 8192);
		assert.deepEqual(policy.budget, { maxInputTokens: 122880, maxOutputTokens: 8192 });
		assert.deepEqual(policy.qwenLimits?.thinking, { input: 131072, output: 8192 });
		assert.deepEqual(policy.qwenLimits?.nonThinking, { input: 131072, output: 8192 });
		assert.equal(policy.dynamicChatOutputLimit, undefined);
	});

	it("never advertises inputs past the stricter Qwen cap when output is small or unknown", () => {
		for (const max_output_length of [undefined, 8192]) {
			const live = { ...raw("qwen4-max"), context_length: 1048576, max_output_length };
			const policy = resolveModelPolicy(live, live, chat, settings);
			assert.deepEqual(policy.budget, { maxInputTokens: 983616, maxOutputTokens: max_output_length ?? 4096 });
			assert.equal(policy.dynamicChatOutputLimit, undefined);
		}
	});

	it("keeps Kimi on Chat by default and recognizes tools when users select cloud Messages", () => {
		const selected = { ...messages, source: "user" } as const;
		for (const id of ["kimi-k3", "kimi-k3.1-pro"]) {
			const m = raw(id);
			assert.equal(policies[id].preferred, "openai", id);
			for (const route of [chat, selected]) {
				const p = resolveModelPolicy(m, enrichModelWithBuiltInMetadata(m), route, settings);
				assert.equal(p.tools.enabled, true, id + "/" + route.transport);
				assert.equal(p.toolsOrigin, "catalog");
				assert.equal(p.hasReplayProfile, true);
			}
			assert.equal(resolveModelPolicy(m, m, responses, settings).tools.enabled, false);
			assert.equal(resolveModelPolicy(m, m, selected, settings, false).tools.enabled, false);
			const denied = { ...m, protocolCapabilities: { anthropic: { toolCalling: false } } };
			const blocked = resolveModelPolicy(denied, denied, selected, settings);
			assert.equal(blocked.tools.enabled, false);
			assert.equal(blocked.toolsOrigin, "api-protocol");
			const disabled = { ...settings, tools: { disablePatterns: [id] } };
			assert.equal(resolveModelPolicy(m, m, selected, disabled).toolsOrigin, "user-disabled");
		}
	});

	it("keeps forced K3.1 Pro replay despite stale settings and respects an explicit service opt-out", () => {
		const m = raw("kimi-k3.1-pro");
		const legacy = { ...settings, explicitDisable: true, disabled: ["kimi-*"], enabledReplay: [] };
		const policy = resolveModelPolicy(m, m, chat, legacy);
		const controls = resolveReplayControls(policy, "disabled");
		assert.equal(controls.forceDisableThinking, false);
		assert.equal(controls.replayRequiredByProfile, true);
		assert.equal(controls.enabled, true);
		assert.deepEqual(controls.diagnostic, { effective: "enabled", source: "profile" });
		const denied = { ...m, protocolCapabilities: { openai: { reasoning: false } } };
		const blocked = resolveModelPolicy(denied, m, chat, legacy);
		assert.equal(blocked.profile.chatTitle, undefined);
		assert.equal(resolveReplayControls(blocked).enabled, false);
		assert.equal(resolveModelPolicy(m, m, messages, settings).profile.chatTitle, undefined);
	});

	it("overrides the DeepSeek V4 guard only on the reviewed cloud 1017 Messages route", () => {
		const id = "deepseek-v4.1-flash-1017";
		const m = raw(id);
		const policy = resolveModelPolicy(m, m, messages, settings);
		assert.equal(policies[id].preferred, "anthropic");
		assert.equal(policy.profile.defaultThinking, "on");
		assert.equal(policy.profile.allowsMissingReplayPayload, true);
		assert.equal(resolveReplayControls(policy).defaultRequestThinkingMode, "enabled");
		assert.equal(resolveReplayControls(policy).replayRequiredByProfile, true);
		assert.equal(resolveReplayControls(policy, "enabled").enabled, true);
		for (const other of [
			resolveModelPolicy(m, m, chat, settings),
			resolveModelPolicy(m, m, messages, settings, false),
			resolveModelPolicy(m, m, { ...messages, baseUrl: "https://private.invalid" }, settings),
			...["deepseek-v4.1-flash-1214", id + "-preview", "deepseek-v4-pro"].map((name) =>
				resolveModelPolicy(raw(name), raw(name), messages, settings)
			),
		]) {
			assert.equal(resolveReplayControls(other).disabled, true);
			assert.equal(resolveReplayControls(other).enabled, false);
			assert.equal(other.profile.canEnableThinking, false);
		}
		const denied = { ...m, protocolCapabilities: { anthropic: { reasoning: false } } };
		const blocked = resolveModelPolicy(denied, m, messages, settings);
		assert.equal(blocked.hasReplayProfile, false);
		assert.equal(resolveReplayControls(blocked, "enabled").enabled, false);
		assert.equal(blocked.profile.currentTurnControl.kind, "none");
	});

	for (const id of ["deepseek-v4.1-flash", "deepseek-v4-pro-0813", "deepseek-v4-pro", "mimo-v2.6-pro"]) {
		it(id + " promotes only the verified Chat route and honors explicit choices", () => {
			const m = raw(id);
			const policy = resolveModelPolicy(m, m, chat, settings);
			assert.equal(policies[id].preferred, "openai");
			assert.equal(policy.profile.allowsMissingReplayPayload, true);
			assert.deepEqual(resolveReplayControls(policy).diagnostic, { effective: "enabled", source: "profile" });
			assert.deepEqual(resolveReplayControls(policy, "disabled").diagnostic, {
				effective: "disabled",
				source: "picker",
			});
			assert.equal(resolveReplayControls(policy, "enabled").enabled, true);
			const locked = { ...settings, explicitDisable: true, disabled: ["*"] };
			const blocked = resolveModelPolicy(m, m, chat, locked);
			assert.equal(resolveReplayControls(blocked, "enabled").thinkingMode, "disabled");
			assert.equal(resolveReplayControls(recommendedThinking(blocked)!).diagnostic.source, "restored");
			const denied = { ...m, protocolCapabilities: { openai: { reasoning: false } } };
			const unavailable = resolveModelPolicy(denied, denied, chat, locked);
			assert.deepEqual(resolveReplayControls(unavailable, "enabled").diagnostic, {
				effective: "disabled",
				source: "service",
			});
			for (const p of [
				unavailable,
				resolveModelPolicy(m, m, messages, locked),
				resolveModelPolicy(m, m, chat, locked, false),
				resolveModelPolicy(m, m, { ...chat, baseUrl: "https://private.invalid" }, locked),
			]) {
				assert.equal(p.hasReplayProfile, false);
				assert.equal(recommendedThinking(p), undefined);
			}
		});
	}
	it("keeps the fallback guard for unverified Chat adapters", () => {
		for (const id of ["deepseek-v4-flash-0731", "deepseek-v4-preview", "mimo-v2-flash"]) {
			const m = raw(id);
			const policy = resolveModelPolicy(m, m, chat, settings);
			const controls = resolveReplayControls(policy, "enabled");
			assert.equal(controls.thinkingMode, "disabled", id);
			assert.equal(controls.enabled, false);
			assert.equal(controls.diagnostic.source, "builtin");
			assert.equal(controls.diagnostic.pattern, id.startsWith("deepseek") ? "deepseek-v4*" : id);
		}
	});

	it("recognizes full Messages replay independently of the preferred transport", () => {
		for (const id of ["kimi-k3", "kimi-k3.1-pro", "minimax-m4", "minimax-m2.7"]) {
			const m = raw(id);
			const p = resolveModelPolicy(m, m, messages, settings);
			assert.equal(p.hasReplayProfile, true, id);
			assert.equal(resolveReplayControls(p).enabled, true, id);
			assert.equal(resolveModelPolicy(m, m, messages, settings, false).hasReplayProfile, false);
			assert.equal(
				resolveModelPolicy({ ...m, protocolCapabilities: { anthropic: { reasoning: false } } }, m, messages, settings)
					.hasReplayProfile,
				false
			);
		}
	});
	for (const [id, { replay }] of Object.entries(policies)) {
		if (!replay) continue;
		const { transport } = replay;
		assert(transport !== "vertex");
		it(id + " advertises the accepted pair and honors explicit choices", () => {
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
			assert.equal(
				resolveModelPolicy(m, m, route === messages ? chat : messages, settings).hasReplayProfile,
				id === "kimi-k3" || id === "kimi-k3.1-pro" || id === "qwen4-max"
			);
			assert.equal(resolveModelPolicy(m, { ...m, id: id + "-new" }, route, settings).hasReplayProfile, false);
		});
	}
	it("scopes family tool defaults to the selected protocol on the public service", () => {
		for (const [id, transport] of [
			["claude-example", "anthropic"],
			["minimax-m3", "anthropic"],
			["glm-5.1", "openai"],
			["glm-5.2", "openai"],
			["glm-5.3-flash", "openai"],
			["qwen3.6-27b", "openai"],
			["kimi-k2.7-code", "openai"],
			["kimi-k3-test", "openai"],
		] as const) {
			const m = raw(id);
			const model = enrichModelWithBuiltInMetadata(m);
			for (const route of Object.values(routeFor)) {
				const p = resolveModelPolicy(m, model, route, settings);
				assert.equal(p.tools.enabled, route.transport === transport, id + "/" + route.transport);
				assert.equal(p.toolsOrigin, p.tools.enabled ? "family" : "unknown");
				assert.equal(p.hasReplayProfile, false);
				assert.equal(resolveModelPolicy(m, model, route, settings, false).tools.enabled, false);
			}
		}
	});

	it("restricts signed Claude replay to qualified cloud Messages routes and preserves thinking controls", () => {
		for (const id of [
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-opus-5",
			"claude-fable-5",
			"claude-fable-5-1",
			"claude-opus-4-8",
			"claude-opus-4-7",
			"claude-opus-4-6",
			"claude-sonnet-4-6",
		]) {
			const m = raw(id);
			const policy = resolveModelPolicy(m, m, messages, settings);
			assert.equal(policy.hasReplayProfile, true);
			assert.equal(policy.profile.replayRisk, "anthropic-signed-best-effort");
			assert.equal(policy.profile.allowsMissingReplayPayload, true);
			assert.equal(policy.profile.replayScope, "all-assistant-messages");
			const adaptive = id.includes("-4-");
			assert.deepEqual(
				policy.profile.currentTurnControl,
				adaptive ? { kind: "anthropic-thinking", enableMode: "adaptive" } : { kind: "none" }
			);
			assert.equal(policy.profile.canEnableThinking, adaptive);
			assert.equal(resolveReplayControls(policy).thinkingMode, adaptive ? "enabled" : undefined);
			assert.equal(resolveReplayControls(policy).enabled, true);
			assert.equal(resolveReplayControls(policy, "disabled").enabled, false);
			assert.equal(
				resolveReplayControls({ ...policy, settings: { ...settings, enabledReplay: ["*"], explicitDisable: true } })
					.enabled,
				false
			);
			const denied = { ...m, protocolCapabilities: { anthropic: { reasoning: false } } };
			for (const other of [
				resolveModelPolicy(denied, denied, messages, settings),
				resolveModelPolicy(m, m, messages, settings, false),
				resolveModelPolicy(m, m, { ...messages, baseUrl: "https://private.invalid" }, settings),
				resolveModelPolicy(m, raw(m.id + "-test"), messages, settings),
				resolveModelPolicy(m, raw("claude-example"), messages, settings),
				resolveModelPolicy(m, raw("claude-fable-5-2"), messages, settings),
			]) {
				assert.equal(other.hasReplayProfile, false);
				assert.equal(resolveReplayControls(other).enabled, false);
			}
			assert.equal(resolveModelPolicy(m, m, chat, settings).hasReplayProfile, false);
		}
	});

	it("limits native Gemini tools, images and verified replay to reviewed cloud pairs", () => {
		const vertex: ModelRoute = {
			transport: "vertex",
			endpointKind: "generateContent",
			baseUrl: "https://cloud.infini-ai.com/maas/v1beta",
			source: "catalog",
		};
		for (const id of [
			"gemini-3.1-flash-lite-preview",
			"gemini-3.5-flash",
			"gemini-3.5-flash-lite",
			"gemini-3.8-flash",
			"gemini-4-argon",
			"gemini-4-hydrogen",
		]) {
			const m = raw(id);
			const reviewed = resolveModelPolicy(m, enrichModelWithBuiltInMetadata(m), vertex, settings);
			assert.equal(reviewed.tools.enabled, true, id);
			assert.equal(reviewed.toolsOrigin, "family", id);
			assert.equal(reviewed.imageInput, id !== "gemini-4-argon", id);
			assert.equal(reviewed.imageOrigin, id === "gemini-4-argon" ? "unknown" : "family", id);
			assert.equal(reviewed.hasReplayProfile, true, id);
			assert.equal(reviewed.profile.replayScope, "all-assistant-messages");
			assert.equal(reviewed.profile.replayCarrier, "vertex_parts");
			assert.equal(resolveReplayControls(reviewed).enabled, true);
			for (const alternate of [
				resolveModelPolicy(m, m, chat, settings),
				resolveModelPolicy(m, m, vertex, settings, false),
				resolveModelPolicy(m, m, { ...vertex, baseUrl: "https://other.example/maas/v1beta" }, settings),
				resolveModelPolicy(m, m, { ...vertex, baseUrl: chat.baseUrl }, settings),
			]) {
				assert.equal(alternate.tools.enabled, false, id);
				assert.equal(alternate.imageInput, false, id);
				assert.equal(alternate.hasReplayProfile, false, id);
			}
		}

		for (const id of ["gemini-example", "gemini-3.5-flash-preview", "GEMINI-3.5-FLASH", "gemini-4-custom"]) {
			const manual = resolveModelPolicy(raw(id), raw(id), { ...vertex, source: "user" }, settings);
			assert.equal(manual.tools.enabled, false, id);
			assert.equal(manual.imageInput, false, id);
			assert.equal(manual.hasReplayProfile, false, id);
			assert.equal(resolveReplayControls(manual).enabled, true);
			assert.equal(manual.profile.reasoningEffortControl, "none");
		}

		const id = "gemini-4-argon";
		const multimodal = { ...raw(id), model_type: "多模态模型" };
		assert.equal(resolveModelPolicy(multimodal, multimodal, vertex, settings).imageInput, false);
		const explicit = { ...multimodal, protocolCapabilities: { vertex: { imageInput: true } } };
		assert.equal(resolveModelPolicy(explicit, explicit, vertex, settings).imageInput, true);
		const denied = {
			...raw(id),
			protocolCapabilities: { vertex: { toolCalling: false, reasoning: false, imageInput: false } },
		};
		const service = resolveModelPolicy(denied, denied, vertex, settings);
		assert.equal(service.tools.enabled, false);
		assert.equal(service.toolsOrigin, "api-protocol");
		assert.equal(service.imageInput, false);
		assert.equal(service.imageOrigin, "api-protocol");
		assert.equal(service.hasReplayProfile, false);
		assert.equal(resolveReplayControls(service).enabled, false);
		const disabled = resolveModelPolicy(raw(id), raw(id), vertex, {
			...settings,
			tools: { disablePatterns: [id] },
			images: { disablePatterns: [id] },
		});
		assert.equal(disabled.tools.enabled, false);
		assert.equal(disabled.imageInput, false);
	});
	it("limits the GPT agent profile to matched version and variant pairs on cloud Responses", () => {
		// The same variant can have different capabilities across releases.
		for (const [version, variant, matched] of [
			["5.6", "luna", true],
			["6", "luna", false],
			["6.1", "astra", false],
			["6.2", "astra", true],
			["6.3", "sol", false],
			["6.4", "sol", false],
		] as const) {
			const m = raw(`gpt-${version}-${variant}`);
			for (const route of Object.values(routeFor)) {
				const p = resolveModelPolicy(m, m, route, settings);
				const enabled = matched && route.transport === "responses";
				assert.equal(p.promptCacheKey, enabled, m.id);
				assert.equal(p.tools.enabled, enabled, m.id);
				assert.equal(p.hasReplayProfile, enabled, m.id);
				assert.equal(Boolean(p.warnOnChatTools), matched, m.id);
				if (enabled) {
					assert.equal(p.profile.replayCarrier, "responses_output");
					assert.equal(p.profile.replayScope, "all-assistant-messages");
					assert.ok(resolveReplayControls(p).enabled);
				}
			}
		}
	});

	it("keeps service restrictions and private deployments outside the cloud GPT defaults", () => {
		for (const variant of ["sol", "astra"]) {
			const m = raw(`gpt-6-${variant}`);
			const restricted = { ...m, protocolCapabilities: { responses: { toolCalling: false, reasoning: false } } };
			const policy = resolveModelPolicy(restricted, restricted, responses, settings);
			assert.equal(policy.toolsOrigin, "api-protocol");
			assert.equal(policy.tools.enabled, false);
			assert.equal(policy.hasReplayProfile, false);
			assert.equal(policy.profile.replayCarrier, "none");
			for (const other of [
				resolveModelPolicy(m, m, responses, settings, false),
				resolveModelPolicy(m, m, { ...responses, baseUrl: "https://private.invalid/v1" }, settings),
			]) {
				assert.equal(other.tools.enabled, false);
				assert.equal(other.hasReplayProfile, false);
				assert.equal(other.promptCacheKey, false);
				assert.ok(!other.warnOnChatTools);
			}
		}
	});

	it("keeps unrelated and lookalike models out of Agent mode", () => {
		for (const id of [
			"deepseek-ocr-2",
			"deepseek-v40",
			"custom/kimi-k3",
			"kimi-k30",
			"glm-5.30",
			"qwen3.60-27b",
			"qwen3.8-test",
			"qwen4-max-preview",
			"qwen4-max-vl",
			"minimax-music",
			"mimo-v20",
			"future-model",
			"gpt-5.5",
			"gpt-6",
			"pro/gpt-5.4",
		]) {
			const model = raw(id);
			for (const route of Object.values(routeFor)) {
				const p = resolveModelPolicy(model, enrichModelWithBuiltInMetadata(model), route, settings);
				assert.equal(p.tools.enabled, false, id);
				assert.equal(p.hasReplayProfile, false, id);
			}
		}
	});

	it("orders manual overrides, protocol flags, model flags and family defaults independently of vision", () => {
		const m = { ...raw("qwen3.6-27b"), capabilities: { toolCalling: false } };
		const unknown = raw(m.id);
		const auto = resolveModelPolicy(unknown, unknown, chat, settings);
		assert.equal(auto.toolsOrigin, "family");
		assert.equal(auto.imageInput, false);
		assert.equal(resolveModelPolicy(m, m, chat, settings).tools.enabled, false);
		const live = { ...m, protocolCapabilities: { openai: { toolCalling: true } } };
		assert.equal(resolveModelPolicy(live, live, chat, settings).toolsOrigin, "api-protocol");
		const forced = { ...settings, tools: { enablePatterns: ["qwen*"] } };
		assert.equal(resolveModelPolicy(m, m, chat, forced).tools.enabled, true);
		const off = { ...settings, tools: { ...forced.tools, disablePatterns: [m.id] } };
		assert.equal(resolveModelPolicy(live, live, chat, off).toolsOrigin, "user-disabled");
	});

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
