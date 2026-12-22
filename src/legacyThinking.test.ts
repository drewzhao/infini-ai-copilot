import assert from "assert/strict";
import { LegacyThinking } from "./legacyThinking";

const deepseek = "deepseek-v4.1-flash-1017";
const other = "deepseek-v4.1-flash-1214";
const oldList = ["mimo-v2-pro", "mimo-v2.5-pro", "mimo-v2.5", "mimo-v2-omni", "mimo-v2-flash", "deepseek-v4*"];
const oldKey = "infiniai.disableThinkingForModels";
const newKey = "genstudio.disableThinkingForModels";

interface Setting {
	defaultValue?: string[];
	globalValue?: string[];
	workspaceValue?: string[];
	workspaceFolderValue?: string[];
}

function profile(infiniai: Setting, genstudio: Setting = {}) {
	const saved = new Map<string, unknown>();
	const previews: { source: string; models: readonly string[] }[] = [];
	const events: string[] = [];
	const state = {
		get<T>(key: string, fallback?: T): T {
			return (saved.get(key) ?? fallback) as T;
		},
		async update(key: string, value: unknown) {
			saved.set(key, value);
		},
	};
	const start = (approve = true) =>
		new LegacyThinking(state, {
			inspect: (brand) => ({ infiniai, genstudio })[brand],
			async confirm(source, models) {
				previews.push({ source, models });
				return approve;
			},
			restored: () => events.push("refresh"),
			failed: () => events.push("error"),
		});
	return { start, state, saved, previews, events };
}

describe("Review legacy thinking settings", () => {
	it("waits for visible conflicts and restores only the previewed IDs once across restarts", async () => {
		const legacy = { globalValue: ["DeepSeek-v4*", "private-*"] };
		const { start, previews, events, saved } = profile(legacy);
		const review = start();
		await review.review([]);
		await review.review(["kimi-k3"]);
		assert.deepEqual(previews, []);
		assert.equal(saved.size, 0);
		assert.equal(review.pattern(deepseek), "DeepSeek-v4*");
		assert.equal(review.source(deepseek), oldKey);
		assert.equal(review.scope(deepseek), "global");
		assert.equal(review.source("kimi-k3"), undefined);
		const pending = review.review(["kimi-k3", deepseek, deepseek]);
		assert.equal(review.isRestored(deepseek), false);
		await Promise.all([pending, review.review([deepseek])]);
		const restarted = start();
		await restarted.review([deepseek, other]);
		assert.deepEqual(previews, [{ source: oldKey, models: [deepseek] }]);
		assert.deepEqual(events, ["refresh"]);
		assert.deepEqual(restarted.restoredModels(), [deepseek]);
		assert.equal(restarted.isRestored(other), false);
		assert.equal(restarted.isRestored("private-model"), false);
		assert.deepEqual(legacy.globalValue, ["DeepSeek-v4*", "private-*"]);
		assert.doesNotMatch(JSON.stringify([...saved.values()]), /private-/);
	});

	it("honors Keep or dismissal on the copied historical list without prompting again", async () => {
		const { start, previews, events } = profile({}, { globalValue: oldList });
		await start(false).review(["mimo-v2-pro", deepseek]);
		const restarted = start();
		await restarted.review([deepseek]);
		assert.deepEqual(previews, [{ source: newKey, models: [deepseek, "mimo-v2-pro"] }]);
		assert.deepEqual(restarted.restoredModels(), []);
		assert.deepEqual(events, []);
	});

	it("never prompts for built-in defaults, explicit new overrides, or workspace settings", async () => {
		const { start: defaults, previews: defaultsPreviews } = profile({}, { defaultValue: oldList });
		const builtIn = defaults();
		await builtIn.review([deepseek]);
		assert.equal(builtIn.source(deepseek), undefined);
		assert.deepEqual(defaultsPreviews, []);
		const legacy: Setting = { globalValue: oldList };
		const current: Setting = { globalValue: [] };
		const { start, previews } = profile(legacy, current);
		assert.equal(start().source(deepseek), undefined);
		for (const patterns of [["deepseek-v4*"], [...oldList, "extra"], [...oldList].reverse()]) {
			current.globalValue = patterns;
			assert.equal(start().source(deepseek), newKey);
			await start().review([deepseek]);
		}
		legacy.workspaceValue = oldList;
		assert.equal(start().source(deepseek), oldKey);
		assert.equal(start().scope(deepseek), "workspace");
		await start().review([deepseek]);
		current.workspaceValue = [];
		assert.equal(start().source(deepseek), undefined);
		current.workspaceFolderValue = oldList;
		assert.equal(start().scope(deepseek), "workspaceFolder");
		await start().review([deepseek]);
		assert.deepEqual(previews, []);
	});

	it("ties approval to the exact scope, namespace and list even if the same pattern still matches", async () => {
		const legacy: Setting = { globalValue: oldList };
		const current: Setting = {};
		const { start } = profile(legacy, current);
		const review = start();
		await review.review([deepseek]);
		assert.equal(review.isRestored(deepseek), true);
		legacy.workspaceValue = oldList;
		review.reload();
		assert.equal(review.isRestored(deepseek), false);
		delete legacy.workspaceValue;
		current.globalValue = oldList;
		review.reload();
		assert.equal(review.isRestored(deepseek), false);
		delete current.globalValue;
		legacy.globalValue = [...oldList, "custom"];
		review.reload();
		assert.equal(review.isRestored(deepseek), false);
	});

	it("drops a stale confirmation and leaves a newer user decision intact", async () => {
		const current: Setting = {};
		const { start, saved, events } = profile({ globalValue: oldList }, current);
		const review = start();
		const pending = review.review([deepseek]);
		current.globalValue = [deepseek];
		review.reload();
		await pending;
		assert.equal(saved.size, 0);
		assert.deepEqual(events, []);
		assert.equal(review.source(deepseek), newKey);
		assert.equal(review.isRestored(deepseek), false);
	});

	it("keeps settings on storage failure and does not repeat the prompt on discovery", async () => {
		const { start, state, previews, events } = profile({ globalValue: ["*"] });
		state.update = async () => {
			throw new Error("unavailable");
		};
		const review = start();
		await review.review([deepseek]);
		await review.review([deepseek]);
		assert.deepEqual(events, ["error"]);
		assert.equal(previews.length, 1);
		assert.equal(review.isRestored(deepseek), false);
	});
});
