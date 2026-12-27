import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	buildOpenCodeUserAgent,
	OPENCODE_MIN_UA_VERSION,
	getOpenCodeClientVersion,
	sanitizeOpenCodeClientSlug,
} from "../src/identity.js";

const saved = process.env.OPENCODE_UA_VERSION;

afterEach(() => {
	if (saved === undefined) delete process.env.OPENCODE_UA_VERSION;
	else process.env.OPENCODE_UA_VERSION = saved;
});

describe("client identity (UA grammar + v2 floor)", () => {
	it("exposes the v2 baseline floor", () => {
		assert.strictEqual(OPENCODE_MIN_UA_VERSION, "2.6.4");
	});

	it("defaults to the floor with the host's client slug", () => {
		assert.strictEqual(buildOpenCodeUserAgent("neo"), "opencode/latest/2.6.4/neo");
		assert.strictEqual(buildOpenCodeUserAgent("mycli"), "opencode/latest/2.6.4/mycli");
	});

	it("accepts a raised env override", () => {
		process.env.OPENCODE_UA_VERSION = "2.9.0";
		assert.strictEqual(getOpenCodeClientVersion(), "2.9.0");
		assert.strictEqual(buildOpenCodeUserAgent("neo"), "opencode/latest/2.9.0/neo");
	});

	it("clamps versions below the floor", () => {
		process.env.OPENCODE_UA_VERSION = "1.18.0";
		assert.strictEqual(getOpenCodeClientVersion(), "2.6.4");
	});

	it("falls back to the floor on malformed overrides", () => {
		process.env.OPENCODE_UA_VERSION = "banana";
		assert.strictEqual(getOpenCodeClientVersion(), "2.6.4");
	});

	it("clamps small offered client versions up to the floor", () => {
		assert.strictEqual(getOpenCodeClientVersion("1.0.0"), "2.6.4");
		assert.strictEqual(getOpenCodeClientVersion("2.7.1"), "2.7.1");
	});

	it("sanitizes the client slug into [A-Za-z0-9_-]", () => {
		assert.strictEqual(sanitizeOpenCodeClientSlug("My Agent/1.0!"), "MyAgent10");
		assert.strictEqual(buildOpenCodeUserAgent("   "), "opencode/latest/2.6.4/opencode-free");
	});
});
