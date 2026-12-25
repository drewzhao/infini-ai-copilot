import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import host from "./provider.cjs";

const description = "Read files from the current project.";
const tool = {
	name: "readProjectFile",
	description,
	inputSchema: { type: "object", properties: { startLine: { type: "integer" } } },
};

// Local passes the keys and string values separately, adding framing on the host.
// Keep a complete definition in this check to catch double-counted wrappers.
async function countDefinition(count) {
	async function visit(node) {
		if (typeof node === "string") return count(node);
		if (!node || typeof node !== "object") return 0;
		let sum = 0;
		for (const [key, value] of Object.entries(node)) sum += (await count(key)) + (await visit(value));
		return sum;
	}
	const parts = await visit({ name: tool.name, description, parameters: tool.inputSchema });
	return Math.floor((16 + 8 + parts) * 1.1);
}

for (const route of ["cloud", "responses", "anthropic", "private"]) {
	test("Local counts Qwen tool fragments only on cloud Chat Completions • " + route, async (t) => {
		const workspace = await mkdtemp(join(tmpdir(), "genstudio-qwen-tool-"));
		t.after(() => rm(workspace, { recursive: true, force: true }));
		const id = "qwen4-max";
		const other = "kimi-k3";
		let reads = 0;
		host.lm = {
			get tools() {
				reads++;
				return [tool];
			},
		};
		t.after(() => delete host.lm);
		if (route !== "private") {
			const config = route === "cloud" ? {} : { modelRoutes: [{ pattern: id, transport: route }] };
			t.mock.method(host.workspace, "getConfiguration", (section) => ({
				get: (k, fallback) => (section === "genstudio" ? config[k] : undefined) ?? fallback,
				inspect: (k) => ({ globalValue: section === "genstudio" ? config[k] : undefined }),
			}));
		}
		t.mock.method(globalThis, "fetch", async (_url, init) => {
			assert.equal(init.method, "GET");
			return Response.json({
				object: "list",
				data: [id, other].map((id) => ({ id, object: "model", model_type: "大语言模型" })),
			});
		});
		const { provider, models, token, dispose } = await host.openProvider({
			baseUrl: "http://127.0.0.1:1",
			workspace,
			key: randomBytes(32),
		});
		t.after(dispose);
		const qwen = models.find((m) => m.id === id);
		const kimi = models.find((m) => m.id === other);
		assert.ok(qwen && kimi);
		const count = (value) => provider.provideTokenCount(qwen, value, token);
		const original = (value) => provider.provideTokenCount(kimi, value, token);
		const baseline = await original(description);
		assert.equal(await provider.provideTokenCount({ ...qwen }, description, token), baseline);
		assert.equal(await provider.provideTokenCount(qwen, description, { isCancellationRequested: true }), baseline);
		const message = {
			role: host.LanguageModelChatMessageRole.User,
			content: [
				new host.LanguageModelTextPart(description),
				new host.LanguageModelToolCallPart("id", tool.name, { startLine: 1 }),
				new host.LanguageModelToolResultPart("id", [new host.LanguageModelTextPart(description)]),
			],
		};
		assert.equal(await count(message), await original(message));
		assert.equal(reads, 0);
		assert.equal(await count(description), route === "cloud" ? 7 : baseline);
		assert.equal(await count("普通用户消息"), await original("普通用户消息"));
		const short = "请检查这次修改是否影响现有配置。";
		assert.equal(await count(short), route === "cloud" ? 10 : await original(short));
		assert.ok((await count("汉".repeat(63))) <= (await count("汉".repeat(64))));
		assert.equal(await count(description + " Please."), await original(description + " Please."));
		const passage = "读取配置并核对日志".repeat(25);
		const user = { role: host.LanguageModelChatMessageRole.User, content: [new host.LanguageModelTextPart(passage)] };
		const result = { ...user, content: [new host.LanguageModelToolResultPart("id", user.content)] };
		const plain = await count(passage);
		assert.equal(plain, route === "cloud" ? 135 : await original(passage));
		assert.equal(await count(user), plain + 4);
		assert.equal(await count(result), route === "cloud" ? plain + 4 : await original(result));
		assert.equal(await provider.provideTokenCount({ ...qwen }, user, token), await original(user));
		const legacy = await countDefinition(original);
		const measured = await countDefinition(count);
		if (route === "cloud") {
			assert.equal(measured, 55);
			assert.ok(measured < legacy);
			assert.ok(reads > 0);
		} else {
			assert.equal(measured, legacy);
			assert.equal(reads, 0);
		}
	});
}
