import assert from "node:assert/strict";
import {
	cacheRead,
	describeCacheRequest,
	MessagesCacheTracker,
	comparePrefix,
	prunePrefixes,
	type PrefixInput,
	type PrefixRecord,
} from "./anthropic/cacheDiagnostics";
import type { AnthropicRequestBody } from "./anthropic/anthropicTypes";

function input(start: number, scopeKey = "memory:session-one"): PrefixInput {
	return {
		start,
		end: start + 100,
		scopeKey,
		read: cacheRead(0),
		requestedTtl: "5m",
		body: {
			model: "claude-opus-5-5",
			system: "private rules",
			tools: [{ name: "read", description: "private schema" }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "private question" }] },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "", signature: "private signature" },
						{ type: "tool_use", id: "call", name: "read", input: { cache_control: "private argument" } },
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "call",
							content: "private result",
							cache_control: { type: "ephemeral" },
						},
					],
				},
			],
		},
	};
}

describe("Messages cache diagnostics", () => {
	it("counts only wire breakpoints and leaves tool arguments, reasoning and content untouched", () => {
		const { body } = input(1);
		const marker = { type: "ephemeral" } as const;
		body.cache_control = marker;
		body.tools![0].cache_control = marker;
		body.messages.push({ role: "assistant", content: [{ type: "text", text: "private", cache_control: marker }] });
		const before = JSON.stringify(body);
		assert.deepEqual(describeCacheRequest(body, true), {
			sessionIdHeader: "present",
			metadataUserId: "absent",
			breakpoints: ["top_level", "tools", "user", "assistant"],
		});
		assert.equal(JSON.stringify(body), before);
		assert.deepEqual(describeCacheRequest({ model: "model", messages: [] }, false).breakpoints, []);
	});

	it("compares any Messages model without inferring a Claude cache lifetime", () => {
		for (const model of ["glm-5.3", "kimi-k3", "minimax-m4", "deepseek-v4.1-flash-1214", "custom-model"]) {
			const records: PrefixRecord[] = [];
			const first = input(1);
			const next = input(480001);
			first.body.model = next.body.model = model;
			comparePrefix(records, first);
			next.body.tool_choice = { type: "auto" };
			const detail = comparePrefix(records, next);
			assert.equal(detail.comparison, "compared");
			assert.equal(detail.gapMs, 480000);
			assert.equal(detail.settingsChanged, true);
			assert.equal(detail.history, "unchanged");
			assert.equal("pastRequestedTtl" in detail, false);
		}
	});

	it("compares the old boundary and ignores only the moving cache markers", () => {
		function observe(edit: (b: AnthropicRequestBody) => void, gap = 1000) {
			const records: PrefixRecord[] = [];
			assert.equal(comparePrefix(records, input(1)).comparison, "no_baseline");
			const next = input(1 + gap);
			edit(next.body);
			const detail = comparePrefix(records, next);
			assert.equal(detail.comparison, "compared");
			assert.doesNotMatch(JSON.stringify(records), /private|session-one/);
			assert.doesNotMatch(JSON.stringify(detail), /private|session-one|[a-f0-9]{64}/);
			return detail;
		}
		const added = observe((b) => {
			const blocks = b.messages[2].content;
			assert.ok(Array.isArray(blocks) && blocks[0].type === "tool_result");
			delete blocks[0].cache_control;
			b.messages.push({ role: "assistant", content: "answer" }, { role: "user", content: "next" });
		});
		assert.deepEqual(added, {
			read: "zero",
			comparison: "compared",
			gapMs: 1000,
			previousRequestedTtl: "5m",
			pastRequestedTtl: false,
			toolsChanged: false,
			systemChanged: false,
			settingsChanged: false,
			history: "appended",
		});
		assert.equal(observe((b) => b.messages.pop()).history, "shortened");
		assert.equal(
			observe((b) => {
				const blocks = b.messages[1].content;
				assert.ok(Array.isArray(blocks) && blocks[1].type === "tool_use");
				blocks[1].input.cache_control = "edited";
				b.messages.push({ role: "assistant", content: "answer" });
			}).history,
			"changed"
		);
		assert.equal(
			observe((b) => {
				b.messages[0].content = "edited";
			}).history,
			"changed"
		);
		assert.equal(
			observe((b) => {
				b.system = "different";
			}).systemChanged,
			true
		);
		assert.equal(
			observe((b) => {
				b.tools![0].description = "new";
			}).toolsChanged,
			true
		);
		assert.equal(
			observe((b) => {
				b.tool_choice = { type: "any" };
			}).settingsChanged,
			true
		);
		assert.equal(
			observe((b) => {
				b.thinking = { type: "adaptive" };
			}).settingsChanged,
			true
		);
		assert.equal(observe(() => {}, 299999).pastRequestedTtl, false);
		assert.equal(observe(() => {}, 300000).pastRequestedTtl, true);
	});
	it("uses the previous request's TTL without attributing a TTL change to tools or system", () => {
		for (const [ttl, gap, expected] of [
			["1h", 3_599_999, false],
			["1h", 3_600_000, true],
			["5m", 300_000, true],
			[undefined, 3_600_000, undefined],
		] as const) {
			const records: PrefixRecord[] = [];
			const first = input(1);
			first.requestedTtl = ttl;
			const next = input(1 + gap);
			next.requestedTtl = ttl === "1h" ? "5m" : "1h";
			for (const item of [first, next]) {
				const marker = { type: "ephemeral" as const, ...(item.requestedTtl === "1h" && { ttl: item.requestedTtl }) };
				item.body.tools![0].cache_control = marker;
				item.body.system = [{ type: "text", text: "instructions", cache_control: marker }];
			}
			comparePrefix(records, first);
			const result = comparePrefix(records, next);
			assert.equal(result.comparison, "compared");
			assert.equal(result.previousRequestedTtl, ttl);
			assert.equal(result.pastRequestedTtl, expected);
			assert.equal(result.toolsChanged || result.systemChanged, false);
		}
	});
	it("avoids stale and overlapping comparisons and bounds retention", () => {
		const records: PrefixRecord[] = [];
		comparePrefix(records, input(100));
		assert.equal(comparePrefix(records, input(150)).comparison, "overlap");
		assert.equal(comparePrefix(records, { ...input(90), end: 1000 }).comparison, "overlap");
		assert.equal(records[0].start, 150);
		for (let i = 0; i < 60; i++) comparePrefix(records, input(150 + i, "memory:session" + i));
		assert.equal(records.length, 50);
		assert.equal(prunePrefixes(records, 309 + 86400000).length, 0);
		assert.equal(prunePrefixes(records, 309 + 86400000 - 1).length, 1);
	});
	it("distinguishes missing usage and confines memory and unidentified chats to the window", async () => {
		assert.deepEqual([cacheRead(), cacheRead(0), cacheRead(1)], ["unknown", "zero", "hit"]);
		const tracker = new MessagesCacheTracker();
		let calls = 0;
		const archive = {
			prefixes: async () => {
				calls++;
				throw new Error("No key");
			},
		};
		assert.equal((await tracker.observe(input(100), archive)).comparison, "no_baseline");
		assert.equal((await tracker.observe(input(300), archive)).comparison, "compared");
		assert.equal((await tracker.observe(input(400, "unidentified:key"), archive)).comparison, "no_session");
		assert.equal(calls, 0);
		assert.equal((await tracker.observe(input(500, "v3:" + "a".repeat(64)), archive)).comparison, "unavailable");
		assert.equal(calls, 1);
	});
});
