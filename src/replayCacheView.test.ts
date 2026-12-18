import assert from "assert/strict";
import type { QuickPickItem, QuickPickOptions } from "vscode";
import type { ThinkingReplayStoreMode } from "./thinkingMode";
import { MemoryThinkingReplayStorage, ThinkingReplayStore } from "./thinkingReplayStore";

type MenuItem = QuickPickItem & { action?: string; modelId?: string };
type Message = { title: string; flags?: { modal: boolean; detail: string } };

async function harness(hasWorkspace = true) {
	const store = new ThinkingReplayStore();
	const copilot = new ThinkingReplayStore();
	await store.initialize(new MemoryThinkingReplayStorage());
	const commands = new Map<string, () => Promise<void>>();
	const views: { items: MenuItem[]; options: QuickPickOptions }[] = [];
	const prompts: Message[] = [];
	const info: Message[] = [];
	const errors: string[] = [];
	const updates: unknown[][] = [];
	const state = {
		configured: "localEncrypted" as ThinkingReplayStoreMode,
		mode: "localEncrypted" as ThinkingReplayStoreMode,
		follow: true,
		confirm: true,
		cleanupFailed: false,
	};
	const picks: string[] = [];
	const host = {
		commands: {
			registerCommand(name: string, action: () => Promise<void>) {
				commands.set(name, action);
				return {
					dispose() {
						commands.delete(name);
					},
				};
			},
		},
		Disposable: {
			from(...items: { dispose(): void }[]) {
				return {
					dispose() {
						items.forEach((item) => item.dispose());
					},
				};
			},
		},
		ConfigurationTarget: { Global: 1 },
		l10n: {
			t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])),
		},
		workspace: {
			getConfiguration(section: string) {
				assert.ok(section === "genstudio" || section === "infiniai");
				return {
					get: () => state.configured,
					async update(key: string, target: ThinkingReplayStoreMode, scope: number) {
						updates.push([key, target, scope]);
						state.configured = target;
						if (state.follow) state.mode = target;
					},
				};
			},
		},
		window: {
			async showQuickPick(items: MenuItem[], options: QuickPickOptions) {
				if (!items.some((item) => item.action === "copilot")) views.push({ items, options });
				const next = picks.shift();
				return items.find((item) => (item.action ?? item.modelId) === next);
			},
			async showWarningMessage(title: string, flags?: Message["flags"], button?: string) {
				prompts.push({ title, flags });
				return state.confirm ? button : undefined;
			},
			showInformationMessage(title: string, flags?: Message["flags"]) {
				info.push({ title, flags });
			},
			showErrorMessage(title: string) {
				errors.push(title);
			},
		},
	};
	const Module = require("module");
	const original = Module._load;
	const path = require.resolve("./views/replayCache");
	const utils = require.resolve("./utils");
	const oldUtils = require.cache[utils];
	delete require.cache[path];
	delete require.cache[utils];
	Module._load = (name: string, ...args: unknown[]) => (name === "vscode" ? host : original(name, ...args));
	try {
		const view = require("./views/replayCache") as typeof import("./views/replayCache");
		const disposable = view.registerReplayCacheCommands(store, hasWorkspace, async () => state, copilot);
		return {
			store,
			copilot,
			commands,
			views,
			prompts,
			info,
			errors,
			updates,
			state,
			disposable,
			async manage(...selected: string[]) {
				picks.push("workspace", ...selected);
				await commands.get("genstudio.manageThinkingReplayCache")!();
			},
			async clear(scope = "workspace") {
				picks.push(scope);
				await commands.get("genstudio.clearThinkingReplayCache")!();
			},
			async add(modelId: string) {
				const turn = store.beginTurn(modelId);
				store.recordToolCall(turn.turnId, "private-tool-call");
				store.appendReasoning(turn.turnId, "private-text");
				await store.commit(turn.turnId);
			},
		};
	} finally {
		Module._load = original;
		delete require.cache[path];
		if (oldUtils) require.cache[utils] = oldUtils;
		else delete require.cache[utils];
	}
}

describe("Replay cache management UI", () => {
	it("shows active storage, usage and retention with no reasoning or tool identifiers", async () => {
		const h = await harness();
		await h.add("model-a");
		await h.manage("details");
		assert.equal(h.views[0].options.placeHolder, "Encrypted on this device");
		assert.match(h.views[0].options.title!, /Current workspace/);
		assert.match(h.info[0].flags!.detail, /1 \/ 2000 entries · 12 B \/ 16.0 MiB · up to 7 days/);
		assert.match(h.info[0].flags!.detail, /GenStudio: Show Diagnostics/);
		assert.doesNotMatch(JSON.stringify([h.views, h.info]), /private-text|private-tool-call/);
		assert.deepEqual(h.errors, []);
		h.disposable.dispose();
		assert.equal(h.commands.size, 0);
	});

	it("shows memory fallback even when the user selected encryption", async () => {
		const h = await harness(false);
		h.state.mode = "memory";
		await h.manage("details");
		assert.match(h.views[0].options.title!, /Windows without a workspace/);
		assert.match(h.views[0].options.placeHolder!, /encrypted storage unavailable/);
		assert.equal(
			h.views[0].items.some((item) => item.action === "model"),
			false
		);
		assert.match(h.info[0].flags!.detail, /Reloading VS Code discards/);
	});

	it("confirms profile-wide deletion separately and leaves workspace records intact", async () => {
		const h = await harness();
		await h.add("model-a");
		const turn = h.copilot.beginTurn("model-a");
		h.copilot.recordToolCall(turn.turnId, "call");
		h.copilot.appendReasoning(turn.turnId, "copilot");
		await h.copilot.commit(turn.turnId);
		h.state.confirm = true;
		await h.clear("copilot");
		assert.match(h.prompts[0].title, /Copilot sessions in this VS Code profile/);
		assert.equal(h.copilot.stats().entryCount, 0);
		assert.equal(h.store.stats().entryCount, 1);
	});

	it("asks for confirmation and clears only the selected model", async () => {
		const h = await harness();
		await h.add("model-a");
		await h.add("model-b");
		await h.manage("model");
		assert.equal(h.prompts.length, 0);
		h.state.confirm = false;
		await h.manage("model", "model-a");
		assert.equal(h.store.stats().entryCount, 2);
		assert.equal(h.info.length, 0);
		h.state.confirm = true;
		await h.manage("model", "model-a");
		assert.match(h.prompts[1].title, /Current workspace .*model-a/);
		assert.equal(h.prompts[1].flags?.modal, true);
		assert.match(h.prompts[1].flags!.detail, /does not delete your VS Code chats/);
		assert.equal(h.store.lookup("model-a", "private-tool-call"), undefined);
		assert.ok(h.store.lookup("model-b", "private-tool-call"));
		assert.doesNotMatch(JSON.stringify([h.views, h.prompts, h.info]), /private-text|private-tool-call/);
	});

	it("both entry points protect workspace-wide deletion, including pending turns", async () => {
		const h = await harness();
		await h.add("model-a");
		h.store.beginTurn("model-b");
		h.state.confirm = false;
		await h.clear();
		assert.equal(h.store.stats().entryCount, 1);
		assert.equal(h.store.stats().pendingCount, 1);
		h.state.confirm = true;
		await h.manage("clear");
		assert.equal(h.prompts[0].title, h.prompts[1].title);
		assert.deepEqual(h.store.stats(), { entryCount: 0, totalBytes: 0, pendingCount: 0 });
	});

	it("confirms global mode changes and explains memory loss in both directions", async () => {
		const h = await harness();
		h.state.confirm = false;
		await h.manage("mode");
		assert.deepEqual(h.updates, []);
		h.state.confirm = true;
		await h.manage("mode");
		await h.manage("mode");
		assert.deepEqual(h.updates, [
			["thinkingReplayStore", "memory", 1],
			["thinkingReplayStore", "localEncrypted", 1],
		]);
		assert.match(h.prompts[1].flags!.detail, /all workspaces.*deletes.*Reloading VS Code/);
		assert.match(h.prompts[2].flags!.detail, /all workspaces.*future replies.*will be lost/);
	});

	it("does not report success if encryption falls back or cache cleanup fails", async () => {
		const h = await harness();
		h.state.cleanupFailed = true;
		await h.manage("mode");
		h.state.cleanupFailed = false;
		h.state.follow = false;
		await h.manage("mode");
		assert.match(h.prompts[1].title, /could not be removed/);
		assert.match(h.prompts[3].title, /not active/);
		assert.deepEqual(h.info, []);
	});

	it("hides underlying error details when deletion fails", async () => {
		const h = await harness();
		h.store.clear = async () => {
			throw new Error("private-filename");
		};
		await h.clear();
		assert.deepEqual(h.info, []);
		assert.equal(h.errors.length, 1);
		assert.doesNotMatch(h.errors[0], /private-filename/);
	});
});
