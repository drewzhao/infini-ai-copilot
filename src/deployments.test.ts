import assert from "assert/strict";
import type { WorkspaceConfiguration } from "vscode";
import { deployment, DEPLOYMENTS_KEY, Deployments, sameDeployment } from "./deployments";
import { CLOUD_GATEWAY, defaultProfile, makeProfile, safeServiceUrl } from "./providerProfile";
import { getGenStudioConfiguration } from "./brandConfiguration";

function store() {
	const secrets = new Map<string, string>();
	const db = new Deployments({
		async get(key) {
			return secrets.get(key);
		},
		async store(key, value) {
			secrets.set(key, value);
		},
		async delete(key) {
			secrets.delete(key);
		},
	});
	return { db, secrets };
}

function settings(user: Record<string, string | undefined>, workspace: Record<string, unknown> = {}) {
	return getGenStudioConfiguration({
		getConfiguration: (section) =>
			({
				inspect: (key: string) => ({
					key,
					globalValue: section === "genstudio" ? user[key] : undefined,
					workspaceValue: workspace[key],
				}),
			}) as WorkspaceConfiguration,
	});
}

describe("GenStudio service profiles", () => {
	it("uses one cloud root, preserving correct API version segments", () => {
		const p = defaultProfile(settings({}));
		assert.equal(p.gateway, CLOUD_GATEWAY);
		assert.deepEqual(p.bases, {
			openai: CLOUD_GATEWAY + "/v1",
			responses: CLOUD_GATEWAY + "/v1",
			anthropic: CLOUD_GATEWAY,
			vertex: CLOUD_GATEWAY + "/v1beta",
		});
		assert.equal(p.discovery, CLOUD_GATEWAY + "/v1/models");
		assert.equal(p.dashboard, "https://cloud.infini-ai.com");
		const beta = makeProfile("test", "Test", CLOUD_GATEWAY + "/v1beta/");
		assert.deepEqual(beta.bases, p.bases);
		assert.equal(beta.discovery, p.discovery);
	});
	it("keeps siblings on the private host when just one address is set", () => {
		const root = "https://intranet.example/tenant/maas";
		for (const config of [
			{ gatewayUrl: root + "/v1/" },
			{ baseUrl: root + "/v1" },
			{ "anthropic.baseUrl": root },
			{ modelDiscoveryUrl: root + "/v1/models" },
		]) {
			const p = defaultProfile(settings(config));
			assert.equal(p.discovery, root + "/v1/models");
			assert.equal(p.bases.anthropic, root);
			assert.equal(p.bases.responses, root + "/v1");
			assert.equal(p.bases.vertex, root + "/v1");
		}
	});
	it("honors an explicitly split legacy setup until the user chooses a unified gateway", () => {
		const legacy = {
			baseUrl: "https://one.example/v1",
			"anthropic.baseUrl": "https://two.example",
			modelDiscoveryUrl: "https://one.example/catalog",
		};
		const p = defaultProfile(settings(legacy));
		assert.equal(p.split, true);
		assert.equal(p.discovery, legacy.modelDiscoveryUrl);
		assert.equal(p.bases.anthropic, legacy["anthropic.baseUrl"]);
		const gatewayUrl = "https://three.example";
		assert.deepEqual(
			defaultProfile(settings({ ...legacy, gatewayUrl })),
			makeProfile("default", "GenStudio", gatewayUrl)
		);
	});
	it("ignores workspace endpoint and route changes", () => {
		const cfg = settings(
			{},
			{
				gatewayUrl: "https://untrusted.example",
				baseUrl: "https://untrusted.example/v1",
				modelRoutes: [{ pattern: "*", transport: "openai", baseUrl: "https://untrusted.example" }],
			}
		);
		assert.equal(defaultProfile(cfg).gateway, CLOUD_GATEWAY);
		assert.deepEqual(cfg.get("modelRoutes", []), []);
	});
	it("rejects ambiguous or insecure destinations", () => {
		for (const url of [
			"http://intranet",
			"https://user:pass@test.example",
			"https://test.invalid?apiKey=unsafe",
			"https://test.invalid#fragment",
			"https://test.invalid/%2Fab",
			"file:///somewhere",
			"https://test.invalid/v1/chat/completions",
			"https://test.invalid/v1/models",
			"https://test.invalid/v1/responses",
			"https://test.invalid/v1/messages",
			"https://test.invalid/v1beta/models/demo:generateContent",
			"https://test.invalid/v1beta/models/demo:streamGenerateContent",
		]) {
			assert.throws(() => makeProfile("id", "label", url));
		}
		assert.equal(safeServiceUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
	});
	it("keeps protocol overrides local to the deployment and preserves them across key rotation", async () => {
		const { db, secrets } = store();
		const first = deployment("one", CLOUD_GATEWAY, "key1");
		const second = deployment("two", CLOUD_GATEWAY, "key1");
		await db.save(first);
		await db.save(second);
		await db.switchProtocol(first.profile.id, "model-1", "responses");
		const current = (await db.list())[0];
		assert.deepEqual(current.profile.routes, [{ pattern: "model-1", transport: "responses" }]);
		assert(!sameDeployment(first, current));
		assert.equal((await db.list())[1].profile.routes, undefined);
		await assert.rejects(db.remove(first));
		await assert.rejects(db.save(deployment("one", "https://other.invalid", "key2", first.profile.id), current));
		await db.save(deployment("one", CLOUD_GATEWAY, "key2", first.profile.id), current);
		const replacement = (await db.list())[1];
		assert(!sameDeployment(current, replacement));
		assert.deepEqual(replacement.profile.routes, current.profile.routes);
		await db.switchProtocol(first.profile.id, "model-1");
		assert.deepEqual((await db.list())[1].profile.routes, []);
		await db.remove((await db.list())[1]);
		await db.remove(second);
		assert.equal(secrets.size, 0);
	});
	it("persists native Gemini overrides on the selected deployment only", async () => {
		const { db } = store();
		const first = deployment("one", CLOUD_GATEWAY, "key1");
		const second = deployment("two", "https://private.example/maas", "key2");
		await db.save(first);
		await db.save(second);
		await db.switchProtocol(first.profile.id, "gemini-example", "vertex");
		const [configured, unchanged] = await db.list();
		assert.deepEqual(configured.profile.routes, [{ pattern: "gemini-example", transport: "vertex" }]);
		assert.equal(configured.profile.bases.vertex, CLOUD_GATEWAY + "/v1beta");
		assert.equal(unchanged.profile.routes, undefined);
		assert.equal(unchanged.profile.bases.vertex, "https://private.example/maas/v1");
		await db.switchProtocol(first.profile.id, "gemini-example");
		assert.deepEqual((await db.list())[0].profile.routes, []);
	});
	it("fails closed on malformed, duplicate, or unknown records", async () => {
		const { db, secrets } = store();
		await db.save(deployment("one", CLOUD_GATEWAY, "key1"));
		await assert.rejects(db.save(deployment("One", CLOUD_GATEWAY, "key2")));
		await assert.rejects(db.switchProtocol("nonexistent", "id", "responses"));
		secrets.set(DEPLOYMENTS_KEY, '[{"apiKey":"key1"}]');
		await assert.rejects(db.list(), (e: Error) => /secret storage/.test(e.message) && !e.message.includes("key1"));
	});
});
