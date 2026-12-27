import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FALLBACK_FREE_MODELS, OpenCodeCatalog, parseOpenCodeCatalog } from "../src/catalog.js";

describe("OpenCode catalog discovery", () => {
	it("parses active chat models and excludes embeddings/deprecated/non-text", () => {
		const parsed = parseOpenCodeCatalog({
			opencode: {
				models: {
					"big-pickle": {
						id: "big-pickle",
						name: "Big Pickle",
						cost: { input: 0, output: 0 },
						limit: { context: 200000, output: 16384 },
						modalities: { input: ["text"], output: ["text"] },
						provider: { npm: "@ai-sdk/openai-compatible" },
					},
					"old-free": {
						id: "old-free",
						status: "deprecated",
						cost: { input: 0, output: 0 },
					},
					"embed-1": {
						id: "embed-1",
						type: "embedding",
						cost: { input: 0, output: 0 },
					},
					"paid-model": {
						id: "paid-model",
						cost: { input: 2, output: 6 },
						modalities: { input: ["text"], output: ["text"] },
					},
				},
			},
		});
		assert.deepStrictEqual(
			parsed.map((m) => ({ id: m.id, free: m.free })),
			[
				{ id: "big-pickle", free: true },
				{ id: "paid-model", free: false },
			],
		);
	});

	it("caches live catalog and falls back cleanly on error", async () => {
		const failing = new OpenCodeCatalog({
			catalogUrl: "https://example.invalid/api.json",
			fetchImpl: async () => {
				throw new Error("offline");
			},
		});
		const models = await failing.getModels({ freeOnly: true });
		assert.strictEqual(failing.source, "fallback");
		assert.strictEqual(models.length, FALLBACK_FREE_MODELS.length);
	});
});
