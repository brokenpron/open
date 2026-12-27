import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
// @ts-expect-error ESM server module without declaration file
import { createProxyServer } from "../server.mjs";
import { startMockGateway, stopMockGateway, textChunk, type MockGateway } from "./helpers.js";

let gateway: MockGateway | undefined;
let closeProxy: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeProxy) {
		await closeProxy();
		closeProxy = undefined;
	}
	if (gateway) {
		await stopMockGateway(gateway);
		gateway = undefined;
	}
});

async function startProxy(opts: Record<string, unknown>) {
	const instance = createProxyServer({
		retryBackoffMs: 1,
		catalogUrl: "https://example.invalid/api.json",
		...opts,
	});
	await new Promise<void>((resolve) => instance.server.listen(0, "127.0.0.1", resolve));
	const { port } = instance.server.address() as AddressInfo;
	closeProxy = () => new Promise<void>((resolve) => instance.server.close(() => resolve()));
	return { url: `http://127.0.0.1:${port}`, instance };
}

const READ_FILE_TOOL = {
	type: "function",
	function: {
		name: "read_file",
		description: "Read a file from disk",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
};

describe("server.mjs OpenAI-compatible proxy", () => {
	it("enforces PROXY_API_KEY, strips it before upstream, and exposes /health publicly", async () => {
		gateway = await startMockGateway([{ sse: [textChunk({ content: "ok" }), textChunk({}, "stop")] }]);
		const proxy = await startProxy({
			baseUrl: gateway.baseUrl,
			proxyApiKey: "proxy-secret",
			upstreamApiKey: "upstream-secret",
		});

		const health = await fetch(`${proxy.url}/health`);
		assert.strictEqual(health.status, 200);

		const unauth = await fetch(`${proxy.url}/v1/models`);
		assert.strictEqual(unauth.status, 401);

		const chat = await fetch(`${proxy.url}/v1/chat/completions`, {
			method: "POST",
			headers: {
				Authorization: "Bearer proxy-secret",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: "opencode/deepseek-v4.1-flash-free",
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		assert.strictEqual(chat.status, 200);
		const data = (await chat.json()) as any;
		assert.strictEqual(data.choices[0].message.content, "ok");
		assert.strictEqual(gateway.requests[0]!.headers.authorization, "Bearer upstream-secret");
	});

	it("translates Hermes read_file <-> read bidirectionally in keyless mode", async () => {
		gateway = await startMockGateway([
			{
				sse: [
					textChunk({
						tool_calls: [
							{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
						],
					}),
					textChunk({}, "tool_calls"),
				],
			},
		]);
		const proxy = await startProxy({ baseUrl: gateway.baseUrl, proxyApiKey: "k" });

		const res = await fetch(`${proxy.url}/v1/chat/completions`, {
			method: "POST",
			headers: { Authorization: "Bearer k", "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "deepseek-v4.1-flash-free",
				messages: [{ role: "user", content: "read a.ts" }],
				tools: [READ_FILE_TOOL],
			}),
		});
		assert.strictEqual(res.status, 200);
		const sentBody = JSON.parse(gateway.requests[0]!.body);
		assert.strictEqual(sentBody.tools[0].function.name, "read");

		const payload = (await res.json()) as any;
		assert.strictEqual(payload.choices[0].message.tool_calls[0].function.name, "read_file");
		assert.strictEqual(payload.choices[0].message.content, null);
	});

	it("returns real upstream 403 status before SSE headers commit so 9router can fallback", async () => {
		gateway = await startMockGateway([
			{ status: 403, body: '{"error":{"type":"FreeTierError","message":"free tier only"}}' },
		]);
		const proxy = await startProxy({ baseUrl: gateway.baseUrl, proxyApiKey: "k" });

		const res = await fetch(`${proxy.url}/v1/chat/completions`, {
			method: "POST",
			headers: { Authorization: "Bearer k", "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "deepseek-v4.1-flash-free",
				stream: true,
				messages: [{ role: "user", content: "hi" }],
				tools: [READ_FILE_TOOL],
			}),
		});
		assert.strictEqual(res.status, 403);
		const err = (await res.json()) as any;
		assert.strictEqual(err.error.code, "free_tier_rejected");
	});
});
