import assert from "assert/strict";
import {
	configureReplayIdentity,
	createReplayScope,
	getConversationId,
	isPersistentReplayScope,
} from "./replayIdentity";

const sample = {
	apiKey: "test-credential",
	endpoint: "https://example.test/v1",
	modelId: "example",
	transport: "openai",
	profileId: "example-profile",
	conversationId: "session-1234",
};

describe("Replay identity", () => {
	afterEach(() => configureReplayIdentity(""));

	it("keeps the same opaque scope across restarts, bound to the credential, route, model, profile and session", () => {
		const key = Buffer.alloc(32, 8);
		configureReplayIdentity("workspace", key);
		const id = createReplayScope(sample);
		assert.ok(isPersistentReplayScope(id));
		for (const [field, value] of Object.entries(sample)) {
			assert.ok(!id.includes(value));
			assert.notEqual(createReplayScope({ ...sample, [field]: value + "-other" }), id);
		}
		configureReplayIdentity("workspace", Buffer.from(key));
		assert.equal(createReplayScope({ ...sample, endpoint: sample.endpoint + "/" }), id);
		assert.notEqual(createReplayScope({ ...sample, workspace: "other" }), id);
		configureReplayIdentity("other", key);
		assert.notEqual(createReplayScope(sample), id);
		configureReplayIdentity("workspace", Buffer.alloc(32, 9));
		assert.notEqual(createReplayScope(sample), id);
	});

	it("keeps missing or malformed host hints out of durable storage", () => {
		configureReplayIdentity("workspace", Buffer.alloc(32, 6));
		assert.equal(getConversationId({}), undefined);
		assert.equal(
			getConversationId({ modelOptions: { _conversationId: sample.conversationId } }),
			sample.conversationId
		);
		for (const id of [null, undefined, {}, 123, ["session"], "", "  ", " padded ", "a".repeat(513)]) {
			assert.equal(getConversationId({ modelOptions: { _conversationId: id } }), undefined);
			assert.ok(!isPersistentReplayScope(createReplayScope({ ...sample, conversationId: id })));
		}
		const missing = { ...sample, conversationId: undefined };
		const key = createReplayScope(missing);
		assert.equal(createReplayScope(missing), key);
		assert.notEqual(createReplayScope({ ...missing, apiKey: "other" }), key);
		configureReplayIdentity("workspace", Buffer.alloc(32, 6));
		assert.notEqual(createReplayScope(missing), key);
	});

	it("resets memory scopes on reload without a storage secret", () => {
		configureReplayIdentity("workspace");
		const id = createReplayScope(sample);
		assert.ok(!isPersistentReplayScope(id));
		assert.equal(createReplayScope(sample), id);
		configureReplayIdentity("workspace");
		assert.notEqual(createReplayScope(sample), id);
	});
});
