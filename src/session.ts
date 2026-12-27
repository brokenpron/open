/**
 * OpenCode Console session IDs (`ses_<12hex><14base62>`).
 *
 * Matches OpenCode's `Identifier.descending()` encoding:
 *   ~(unix_ms << 12 | counter) & ((1 << 48) - 1) as 12 hex chars + 14 base62 chars.
 *
 * Includes LRU eviction and a 24h TTL so long-running Railway servers never
 * keep session IDs past the upstream timestamp validity window (~30 days).
 */
import { randomBytes } from "node:crypto";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SESSION_CACHE_MAX = 256;
const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let lastMs = 0n;
let lastCounter = 0n;

/** Mint a fresh session ID in OpenCode's `ses_...` descending shape. */
export function mintOpenCodeSessionId(nowMs: number = Date.now()): string {
	const ms = BigInt(Math.trunc(nowMs));
	if (ms === lastMs) {
		lastCounter = lastCounter >= 0xfffn ? 1n : lastCounter + 1n;
	} else {
		lastMs = ms;
		lastCounter = 1n;
	}
	const value = ~(ms * 0x1000n + lastCounter) & ((1n << 48n) - 1n);
	const hex = value.toString(16).padStart(12, "0");
	const tail = Array.from(randomBytes(14), (b) => BASE62.charAt(b % 62)).join("");
	return `ses_${hex}${tail}`;
}

interface CacheEntry {
	id: string;
	createdAt: number;
}

const sessionCache = new Map<string, CacheEntry>();

/**
 * Stable Console session ID for a host conversation key.
 * Automatically re-mints entries older than 24h and refreshes LRU order on hit.
 */
export function getOpenCodeSessionId(conversationKey?: string, nowMs: number = Date.now()): string {
	if (!conversationKey) return mintOpenCodeSessionId(nowMs);
	const cached = sessionCache.get(conversationKey);
	if (cached && nowMs - cached.createdAt < SESSION_MAX_AGE_MS && nowMs >= cached.createdAt) {
		// Refresh LRU order so active conversations are not evicted early.
		sessionCache.delete(conversationKey);
		sessionCache.set(conversationKey, cached);
		return cached.id;
	}
	if (cached) {
		sessionCache.delete(conversationKey);
	}
	const minted = mintOpenCodeSessionId(nowMs);
	if (sessionCache.size >= SESSION_CACHE_MAX) {
		const oldest = sessionCache.keys().next().value;
		if (oldest !== undefined) sessionCache.delete(oldest);
	}
	sessionCache.set(conversationKey, { id: minted, createdAt: nowMs });
	return minted;
}

/** Reset the process-level cache (used by tests). */
export function resetSessionIdCache(): void {
	sessionCache.clear();
}
