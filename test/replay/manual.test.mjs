import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { observe } from "./observe.mjs";
import { print } from "./reports/index.mjs";

test("the manual report records only the confirmed Session Target, even on interruption", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "observation-"));
	const previous = process.exitCode;
	t.after(async () => {
		process.exitCode = previous;
		await rm(dir, { recursive: true, force: true });
	});
	const upstream = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected upstream request"));
	const output = t.mock.method(console, "log", () => {});
	const printedHarness = () => output.mock.calls.findLast((call) => call.arguments[1] === "harness")?.arguments[2];
	t.mock.method(console, "error", () => {});
	for (const [answer, expected] of [
		["copilot", "Copilot"],
		[" Local ", "Local"],
		["stop", "unknown"],
	]) {
		const file = join(dir, expected + ".json");
		const inputs = ["unrecognized-private-input", answer];
		const question = async (prompt) =>
			prompt.startsWith("Confirm Session Target") ? (inputs.shift() ?? "stop") : "stop";
		await observe("kimi-k3", 1, file, { log() {}, rl: { question, on() {}, close() {} } });
		const raw = await readFile(file, "utf8");
		const data = JSON.parse(raw);
		assert.equal(data.harness, expected);
		assert.equal(data.results[0].complete, false);
		assert.equal(process.exitCode, 1);
		assert.doesNotMatch(raw, /unrecognized-private-input/);
		assert.equal(printedHarness(), expected);
		if (expected === "Copilot") {
			// Older reports named Copilot in the mode without checking Session Target.
			delete data.harness;
			print(data);
			assert.equal(printedHarness(), "unknown");
		}
	}
	assert.equal(upstream.mock.callCount(), 0);
});

test("manual observer rejects untagged traffic, validates synthetic resume and deletes isolated profile", async () => {
	const dir = await mkdtemp(join(tmpdir(), "observation-"));
	const file = join(dir, "report.json");
	let profile,
		project,
		tag,
		prompt,
		turn = 0,
		answer,
		tool;
	const marks = [],
		history = [];
	const log = (message, ...args) => {
		if (message.startsWith("code --user")) {
			[, profile, , , , , , project] = message.split('"');
		}
		if (message.startsWith("Send this")) [, , tag, prompt] = args;
		if (message.startsWith("Start a fresh")) history.length = 0;
	};
	const send = async () => ({ status: 200, sse: chatFixture({ answer, turn: ++turn, tool }) });
	const id = "kimi-k3";
	const question = async (q) => {
		if (q.startsWith("Close")) return "";
		const get = async (path) => JSON.parse(await readFile(join(profile, "User", path), "utf8"));
		const [{ apiKey }] = await get("chatLanguageModels.json");
		const url = (await get("settings.json"))["genstudio.baseUrl"] + "/chat/completions";
		assert.ok(url.startsWith("http://127.0.0.1:"));
		const post = (messages) =>
			fetch(url, {
				method: "POST",
				headers: { Authorization: "Bearer " + apiKey },
				body: JSON.stringify({ stream: true, model: id, tools: [{ name: "read_marker" }], messages }),
			});
		assert.equal((await post(history)).status, 422);
		history.push({ role: "user", content: tag + " " + prompt });
		const name = prompt.match(/part\d\.txt/)?.[0];
		const ask = async () => {
			assert.equal((await post(history)).status, 200);
			const call = {
				id: "call_abcdefghijklmno_" + turn,
				function: { name: "read_marker", arguments: '{"record":281}' },
			};
			history.push({
				role: "assistant",
				content: tool ? undefined : answer,
				reasoning_content: "synthetic " + turn + " 推理 ",
				tool_calls: tool ? [call] : undefined,
			});
			if (tool) history.push({ role: "tool", content: answer, tool_call_id: call.id });
		};
		if (name) {
			const data = await readFile(join(project, name), "utf8");
			answer = data.split(" ").at(-1).trim();
			marks.push(answer);
			tool = true;
			await ask();
		}
		tool = false;
		answer = prompt.startsWith("Without tools") ? marks.join(" ") : "OK";
		await ask();
		return "";
	};
	try {
		await observe(id, 2, file, { send, log, rl: { question, on() {}, close() {} } });
		const raw = await readFile(file, "utf8");
		const report = JSON.parse(raw);
		assert.equal(report.harness, "simulated-vscode-host");
		const result = report.results[0];
		assert.equal(result.complete, true);
		assert.equal(result.completedRestarts, 2);
		assert.equal(result.checks.at(-1).expected, 0);
		assert.equal(marks.length, 5);
		for (const sensitive of [tag, ...marks, "synthetic 1", "read_marker", project])
			assert.equal(raw.includes(sensitive), false);
		await assert.rejects(readFile(join(profile, "User", "settings.json")), { code: "ENOENT" });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
