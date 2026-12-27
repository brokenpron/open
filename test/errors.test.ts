import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	classifyGatewayError,
	errorCodeToHttpStatus,
	isFreeOpenCodeModelId,
	isOpenCodeStaleCredentialError,
	OpenCodeFreeError,
} from "../src/errors.js";

describe("gateway error classification", () => {
	it("classifies the free-tier gate", () => {
		const err = classifyGatewayError(
			403,
			'{"type":"error","error":{"type":"FreeTierError","message":"OpenCode\'s free tier can only be used from within OpenCode."}}',
		);
		assert.strictEqual(err.code, "free_tier_rejected");
		assert.strictEqual(err.status, 403);
		assert.match(err.detail!, /FreeTierError/);
	});

	it("classifies IP abuse blocking separately", () => {
		const err = classifyGatewayError(
			403,
			'{"error":{"message":"We detected abusive traffic from this IP"}}',
		);
		assert.strictEqual(err.code, "ip_blocked");
		assert.strictEqual(err.status, 403);
		assert.ok(err.detail);
	});

	it("classifies free usage exhaustion as non-retryable quota code", () => {
		const err = classifyGatewayError(429, '{"error":{"message":"Free usage exceeded"}}');
		assert.strictEqual(err.code, "free_usage_exceeded");
		assert.strictEqual(err.status, 429);
		assert.ok(err.detail);
	});

	it("classifies the 426 upgrade gate", () => {
		const err = classifyGatewayError(
			426,
			'{"type":"error","error":{"type":"UpgradeRequired","message":"OpenCode 2.6.4 or newer required"}}',
		);
		assert.strictEqual(err.code, "upgrade_required");
		assert.match(err.message, /OPENCODE_UA_VERSION/);
		assert.strictEqual(err.status, 426);
	});

	it("classifies upstream invalid credentials and expired keys", () => {
		assert.strictEqual(
			classifyGatewayError(401, '{"error":{"message":"Upstream request failed: Invalid credential"}}').code,
			"invalid_credential",
		);
		assert.strictEqual(
			classifyGatewayError(401, '{"error":{"code":"api_key_expired","message":"This API key has expired."}}').code,
			"expired_credential",
		);
	});

	it("preserves detail on 429 and gateway errors", () => {
		const r = classifyGatewayError(429, '{"error":{"message":"slow down"}}');
		assert.strictEqual(r.code, "rate_limited");
		assert.ok(r.detail);
		const g = classifyGatewayError(502, "upstream exploded");
		assert.strictEqual(g.code, "gateway_error");
		assert.strictEqual(g.status, 502);
		assert.strictEqual(g.detail, "upstream exploded");
	});
});

describe("helpers", () => {
	it("maps error codes to HTTP status", () => {
		assert.strictEqual(errorCodeToHttpStatus("invalid_request"), 400);
		assert.strictEqual(errorCodeToHttpStatus("invalid_credential"), 401);
		assert.strictEqual(errorCodeToHttpStatus("ip_blocked"), 403);
		assert.strictEqual(errorCodeToHttpStatus("upgrade_required"), 426);
		assert.strictEqual(errorCodeToHttpStatus("free_usage_exceeded"), 429);
		assert.strictEqual(errorCodeToHttpStatus("gateway_error", 503), 503);
		assert.strictEqual(errorCodeToHttpStatus("gateway_error", 0), 502);
	});

	it("matches stale credential verdicts", () => {
		assert.strictEqual(
			isOpenCodeStaleCredentialError('401 {"error":{"message":"Upstream request failed: Invalid credential"}}'),
			true,
		);
		assert.strictEqual(isOpenCodeStaleCredentialError("this API key has expired"), false);
	});

	it("recognizes -free ids, big-pickle, and dynamic catalog ids", () => {
		assert.strictEqual(isFreeOpenCodeModelId("deepseek-v4.1-flash-free"), true);
		assert.strictEqual(isFreeOpenCodeModelId("big-pickle"), true);
		assert.strictEqual(isFreeOpenCodeModelId("custom-zero-cost", new Set(["custom-zero-cost"])), true);
		assert.strictEqual(isFreeOpenCodeModelId("claude-opus-4-6"), false);
		assert.strictEqual(isFreeOpenCodeModelId("free"), false);
	});

	it("keeps OpenCodeFreeError instanceof Error", () => {
		const err = new OpenCodeFreeError("gateway_error", "boom", 500);
		assert.ok(err instanceof Error);
		assert.strictEqual(err.name, "OpenCodeFreeError");
	});
});
