import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	getOpenCodeSessionId,
	mintOpenCodeSessionId,
	resetSessionIdCache,
} from "../src/session.js";

const SESSION_SHAPE = /^ses_[0-9a-f]{12}[A-Za-z0-9]{14}$/;

describe("session id minting", () => {
	it("mints ids in ses_<12hex><14base62> shape", () => {
		assert.match(mintOpenCodeSessionId(), SESSION_SHAPE);
	});

	it("mints distinct ids within the same millisecond", () => {
		const ms = Date.now();
		assert.notStrictEqual(mintOpenCodeSessionId(ms), mintOpenCodeSessionId(ms));
	});

	it("follows the 48-bit descending law (including float timestamps)", () => {
		const id = mintOpenCodeSessionId(1_792_748_121_244.7);
		const raw = BigInt("0x" + id.slice(4, 16));
		const inverted = ~raw & ((1n << 48n) - 1n);
		const low36ofMs = BigInt(1_792_748_121_244) & ((1n << 36n) - 1n);
		assert.strictEqual(inverted >> 12n, low36ofMs);
	});

	it("pins per conversation key and refreshes after 24h TTL", () => {
		resetSessionIdCache();
		const t0 = 1_790_000_000_000;
		const first = getOpenCodeSessionId("conv-ttl", t0);
		const same = getOpenCodeSessionId("conv-ttl", t0 + 60_000);
		const rotated = getOpenCodeSessionId("conv-ttl", t0 + 25 * 60 * 60 * 1000);
		assert.strictEqual(first, same);
		assert.notStrictEqual(first, rotated);
	});

	it("mints per call with no conversation key", () => {
		resetSessionIdCache();
		assert.notStrictEqual(getOpenCodeSessionId(), getOpenCodeSessionId());
	});
});
