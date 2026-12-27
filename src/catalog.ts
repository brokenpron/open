/**
 * Live model catalog discovery via OpenCode's public capability/pricing JSON:
 *   https://models.opencode.ai/api.json
 *
 * Includes a December 2026 fallback seed list so `/v1/models` stays useful
 * even if the catalog host is temporarily unreachable at startup.
 */

export const OPENCODE_CATALOG_URL = "https://models.opencode.ai/api.json";
export const DEFAULT_CATALOG_TTL_MS = 60 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 8_000;

export type CatalogSource = "live" | "fallback";

export interface CatalogModel {
	id: string;
	name: string;
	free: boolean;
	contextWindow?: number | undefined;
	maxOutputTokens?: number | undefined;
	modalities?: { input?: string[] | undefined; output?: string[] | undefined } | undefined;
	reasoning?: boolean | undefined;
	toolCall?: boolean | undefined;
	nativeApi?: "chat" | "responses" | "anthropic" | "google" | "other" | undefined;
}

export interface CatalogOptions {
	catalogUrl?: string | undefined;
	ttlMs?: number | undefined;
	fetchImpl?: typeof fetch | undefined;
}

/**
 * Snapshot of active OpenCode free chat models as of late December 2026.
 * Always superseded automatically when `models.opencode.ai/api.json` responds.
 */
export const FALLBACK_FREE_MODELS: readonly CatalogModel[] = [
	{
		id: "deepseek-v4.1-flash-free",
		name: "DeepSeek V4.1 Flash Free",
		free: true,
		contextWindow: 200_000,
		maxOutputTokens: 32_768,
		modalities: { input: ["text", "image"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "chat",
	},
	{
		id: "big-pickle",
		name: "Big Pickle (Stealth)",
		free: true,
		contextWindow: 200_000,
		modalities: { input: ["text"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "chat",
	},
	{
		id: "hy4-flash-free",
		name: "Hy4.1 Flash Free",
		free: true,
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		modalities: { input: ["text", "image"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "chat",
	},
	{
		id: "mimo-v2.6-flash-free",
		name: "MiMo-V2.6-Flash Free",
		free: true,
		contextWindow: 200_000,
		modalities: { input: ["text", "image"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "chat",
	},
	{
		id: "flint-v1.1-free",
		name: "Flint 1.1 Free",
		free: true,
		contextWindow: 262_144,
		modalities: { input: ["text"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "chat",
	},
	{
		id: "nemotron-3.5-lightning-free",
		name: "Nemotron 3.5 Lightning Free",
		free: true,
		contextWindow: 262_144,
		modalities: { input: ["text"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "chat",
	},
	{
		id: "nemotron-3.5-super-vl-free",
		name: "Nemotron 3.5 Super VL Free",
		free: true,
		contextWindow: 1_048_576,
		modalities: { input: ["text", "image"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "chat",
	},
	{
		id: "iceman-free",
		name: "Iceman Free (Stealth)",
		free: true,
		contextWindow: 262_144,
		modalities: { input: ["text"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "chat",
	},
	{
		id: "muse-ember-1.1-free",
		name: "Muse Ember 1.1 Free",
		free: true,
		contextWindow: 1_048_576,
		modalities: { input: ["text"], output: ["text"] },
		reasoning: true,
		toolCall: true,
		nativeApi: "responses",
	},
];

const EXCLUDED_TYPES = new Set(["embedding", "decision", "image", "audio", "video", "tts", "stt"]);

function mapNativeApi(npm: unknown): CatalogModel["nativeApi"] | undefined {
	if (typeof npm !== "string") return undefined;
	if (npm === "@ai-sdk/openai") return "responses";
	if (npm === "@ai-sdk/anthropic") return "anthropic";
	if (npm === "@ai-sdk/google") return "google";
	if (npm === "@ai-sdk/openai-compatible" || npm === "@ai-sdk/mistral") return "chat";
	return "other";
}

function toStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((item): item is string => typeof item === "string");
}

/** Parse `models.opencode.ai/api.json` (or `models.dev/api.json`) into active chat models. */
export function parseOpenCodeCatalog(raw: unknown): CatalogModel[] {
	if (!raw || typeof raw !== "object") return [];
	const root = raw as Record<string, unknown>;
	const opencode = root.opencode;
	let modelsMap: Record<string, unknown> | undefined;

	if (
		opencode &&
		typeof opencode === "object" &&
		"models" in opencode &&
		opencode.models &&
		typeof opencode.models === "object"
	) {
		modelsMap = opencode.models as Record<string, unknown>;
	} else if (root.models && typeof root.models === "object") {
		modelsMap = root.models as Record<string, unknown>;
	}
	if (!modelsMap) return [];

	const results: CatalogModel[] = [];
	for (const [key, value] of Object.entries(modelsMap)) {
		if (!value || typeof value !== "object") continue;
		const entry = value as Record<string, unknown>;
		const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : key.trim();
		if (!id) continue;

		const status = typeof entry.status === "string" ? entry.status.toLowerCase() : undefined;
		if (status === "deprecated" || status === "retired") continue;

		const type = typeof entry.type === "string" ? entry.type.toLowerCase() : undefined;
		if (type && EXCLUDED_TYPES.has(type)) continue;
		if (/embed/i.test(id)) continue;

		const rawModalities =
			entry.modalities && typeof entry.modalities === "object"
				? (entry.modalities as Record<string, unknown>)
				: undefined;
		const inputModalities = toStringArray(rawModalities?.input);
		const outputModalities = toStringArray(rawModalities?.output);
		if (inputModalities && inputModalities.length > 0 && !inputModalities.includes("text")) continue;
		if (outputModalities && outputModalities.length > 0 && !outputModalities.includes("text")) continue;

		const cost =
			entry.cost && typeof entry.cost === "object"
				? (entry.cost as Record<string, unknown>)
				: undefined;
		const free = cost?.input === 0 && cost?.output === 0;

		const limit =
			entry.limit && typeof entry.limit === "object"
				? (entry.limit as Record<string, unknown>)
				: undefined;
		const contextWindow = typeof limit?.context === "number" ? limit.context : undefined;
		const maxOutputTokens = typeof limit?.output === "number" ? limit.output : undefined;

		const provider =
			entry.provider && typeof entry.provider === "object"
				? (entry.provider as Record<string, unknown>)
				: undefined;
		const nativeApi = mapNativeApi(provider?.npm);

		const modalities =
			inputModalities || outputModalities
				? {
						...(inputModalities ? { input: inputModalities } : {}),
						...(outputModalities ? { output: outputModalities } : {}),
					}
				: undefined;

		results.push({
			id,
			name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id,
			free,
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
			...(modalities !== undefined ? { modalities } : {}),
			...(typeof entry.reasoning === "boolean" ? { reasoning: entry.reasoning } : {}),
			...(typeof entry.tool_call === "boolean" ? { toolCall: entry.tool_call } : {}),
			...(nativeApi !== undefined ? { nativeApi } : {}),
		});
	}

	return results.sort((a, b) => a.id.localeCompare(b.id));
}

export class OpenCodeCatalog {
	readonly #url: string;
	readonly #ttlMs: number;
	readonly #fetchImpl: typeof fetch;
	#models: readonly CatalogModel[] = FALLBACK_FREE_MODELS;
	#source: CatalogSource = "fallback";
	#lastFetchedAt = 0;
	#inFlight: Promise<readonly CatalogModel[]> | undefined;

	constructor(options: CatalogOptions = {}) {
		this.#url = options.catalogUrl?.trim() || OPENCODE_CATALOG_URL;
		this.#ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_CATALOG_TTL_MS);
		this.#fetchImpl =
			options.fetchImpl ?? ((...args) => globalThis.fetch(...(args as Parameters<typeof fetch>)));
	}

	get source(): CatalogSource {
		return this.#source;
	}

	get lastFetchedAt(): number {
		return this.#lastFetchedAt;
	}

	getCachedModels(options?: { freeOnly?: boolean }): CatalogModel[] {
		const freeOnly = options?.freeOnly ?? true;
		return freeOnly ? this.#models.filter((m) => m.free) : [...this.#models];
	}

	async refresh(force = false): Promise<readonly CatalogModel[]> {
		const isFresh = this.#lastFetchedAt > 0 && Date.now() - this.#lastFetchedAt < this.#ttlMs;
		if (!force && isFresh) return this.#models;
		if (this.#inFlight) return this.#inFlight;

		this.#inFlight = (async () => {
			try {
				const res = await this.#fetchImpl(this.#url, {
					method: "GET",
					headers: { Accept: "application/json" },
					signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
				});
				if (!res.ok) return this.#models;
				const parsed = parseOpenCodeCatalog(await res.json());
				if (parsed.length > 0) {
					this.#models = parsed;
					this.#source = "live";
					this.#lastFetchedAt = Date.now();
				}
			} catch {
				// Keep cached / fallback catalog on transient network failures.
			} finally {
				this.#inFlight = undefined;
			}
			return this.#models;
		})();

		return this.#inFlight;
	}

	async getModels(options?: { freeOnly?: boolean }): Promise<CatalogModel[]> {
		await this.refresh(false);
		return this.getCachedModels(options);
	}

	async getFreeModelIds(): Promise<Set<string>> {
		const freeModels = await this.getModels({ freeOnly: true });
		return new Set(freeModels.map((m) => m.id));
	}
}
