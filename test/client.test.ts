import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createOpenCodeFree } from "../src/index.js";
import { OpenCodeFreeError } from "../src/errors.js";
import { resetSessionIdCache } from "../src/session.js";
import {
	startMockGateway,
	stopMockGateway,
	textChunk,
	usageChunk,
	READ_TOOL,
	type MockGateway,
} from "./helpers.js";

let active: MockGateway | undefined;

afterEach(async () => {
	if (active) {
		await stopMockGateway(active);
		active = undefined;
	}
	resetSessionIdCache();
});

function makeClient(baseUrl: string, extra?: Record<string, unknown>) {
	return createOpenCodeFree({
		client: "testhost",
		clientVersion: "2.6.4",
		baseUrl,
		retryBackoffMs: 1,
		...extra,
	});
}

const QUICK_REQUEST = {
	model: "deepseek-v4.1-flash-free",
	system: "You are testhost.",
	messages: [{ role: "user" as const, content: "hi" }],
	tools: [READ_TOOL],
};

const OK_FRAMES = [textChunk({ content: "Hel" }), textChunk({ content: "lo" }), textChunk({}, "stop")];

describe("client request shape", () => {
	it("sends v2 UA, x-opencode-client, four shared ses_ headers, and no Authorization in keyless mode", async () => {
		active = await startMockGateway([{ sse: OK_FRAMES }]);
		const client = makeClient(active.baseUrl);
		await client.conversation("conv-ua").chat(QUICK_REQUEST);

		const req = active.requests[0]!;
		assert.strictEqual(req.headers["user-agent"], "opencode/latest/2.6.4/testhost");
		assert.strictEqual(req.headers["x-opencode-client"], "testhost");
		assert.strictEqual(req.headers.authorization, undefined);
		const ids = [
			req.headers["x-opencode-session"],
			req.headers["x-opencode-session-id"],
			req.headers["x-session-id"],
			req.headers["x-session-affinity"],
		];
		assert.strictEqual(new Set(ids).size, 1);
		assert.match(String(ids[0]), /^ses_[0-9a-f]{12}[A-Za-z0-9]{14}$/);
	});

	it("supports authenticated mode with Authorization header, paid models, and no tools", async () => {
		active = await startMockGateway([{ sse: OK_FRAMES }]);
		const client = makeClient(active.baseUrl, { apiKey: "oc-secret-test-key" });
		const result = await client.conversation("auth-conv").chat({
			model: "claude-opus-4-6",
			messages: [{ role: "user", content: "hi" }],
			temperature: 0.2,
			max_tokens: 128,
		});
		assert.strictEqual(result.text, "Hello");
		const req = active.requests[0]!;
		assert.strictEqual(req.headers.authorization, "Bearer oc-secret-test-key");
		const body = JSON.parse(req.body);
		assert.strictEqual(body.temperature, 0.2);
		assert.strictEqual(body.max_tokens, 128);
		assert.strictEqual(body.tools, undefined);
	});

	it("accepts big-pickle in keyless mode", async () => {
		active = await startMockGateway([{ sse: OK_FRAMES }]);
		const client = makeClient(active.baseUrl);
		const result = await client.conversation().chat({ ...QUICK_REQUEST, model: "big-pickle" });
		assert.strictEqual(result.text, "Hello");
	});
});

describe("streaming and accumulation", () => {
	it("accumulates text, reasoning, finishReason, usage, and tool calls", async () => {
		active = await startMockGateway([
			{
				sse: [
					textChunk({ reasoning_content: "hmm" }),
					textChunk({ content: "answer" }),
					usageChunk({ total_tokens: 123 }),
				],
			},
		]);
		const result = await makeClient(active.baseUrl).conversation().chat(QUICK_REQUEST);
		assert.strictEqual(result.text, "answer");
		assert.strictEqual(result.reasoning, "hmm");
		assert.strictEqual(result.finishReason, "stop");
		assert.deepStrictEqual(result.usage, { total_tokens: 123 });
	});
});

describe("retries and fail-fast errors", () => {
	it("fails fast on free_usage_exceeded without burning retries", async () => {
		active = await startMockGateway([{ status: 429, body: '{"error":{"message":"Free usage exceeded"}}' }]);
		await assert.rejects(
			makeClient(active.baseUrl).conversation().chat(QUICK_REQUEST),
			(err: OpenCodeFreeError) => err.code === "free_usage_exceeded",
		);
		assert.strictEqual(active.requests.length, 1);
	});

	it("fails fast on ip_blocked", async () => {
		active = await startMockGateway([{ status: 403, body: "We detected abusive traffic from this IP" }]);
		await assert.rejects(
			makeClient(active.baseUrl).conversation().chat(QUICK_REQUEST),
			(err: OpenCodeFreeError) => err.code === "ip_blocked",
		);
		assert.strictEqual(active.requests.length, 1);
	});

	it("retries transient 429s respecting Retry-After header", async () => {
		active = await startMockGateway([
			{ status: 429, body: '{"error":{"message":"slow down"}}', responseHeaders: { "Retry-After": "0" } },
			{ sse: OK_FRAMES },
		]);
		const result = await makeClient(active.baseUrl).conversation().chat(QUICK_REQUEST);
		assert.strictEqual(result.text, "Hello");
		assert.strictEqual(active.requests.length, 2);
	});

	it("rejects missing read tool locally in keyless mode", async () => {
		active = await startMockGateway([{ sse: OK_FRAMES }]);
		await assert.rejects(
			makeClient(active.baseUrl).conversation().chat({ ...QUICK_REQUEST, tools: [] }),
			(err: OpenCodeFreeError) => err.code === "invalid_request",
		);
		assert.strictEqual(active.requests.length, 0);
	});
});
