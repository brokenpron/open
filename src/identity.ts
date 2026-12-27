/**
 * Client identity for the OpenCode Console gateway.
 *
 * OpenCode v1 (0.x / 1.x) stopped supporting free models in late October 2026;
 * v2 (2.6.4 as of December 18, 2026) is the current baseline.
 *
 * Grammar: `opencode/latest/<dotted-semver>/<client>` plus matching
 * `x-opencode-client: <client>`.
 */

export const OPENCODE_MIN_UA_VERSION = "2.6.4";

function compareSemver(a: string, b: string): number {
	const [aMajor = 0, aMinor = 0, aPatch = 0] = a.split(".").map(Number);
	const [bMajor = 0, bMinor = 0, bPatch = 0] = b.split(".").map(Number);
	return aMajor - bMajor || aMinor - bMinor || aPatch - bPatch || 0;
}

/** Sanitize a client label into the UA slot `[A-Za-z0-9_-]`. */
export function sanitizeOpenCodeClientSlug(client: string): string {
	return client.trim().replace(/[^a-zA-Z0-9_-]/g, "") || "opencode-free";
}

/**
 * Resolve the version to declare in the UA. Versions below the floor are
 * clamped up. Operators may raise it via `OPENCODE_UA_VERSION` without
 * waiting for a release.
 */
export function getOpenCodeClientVersion(offered?: string): string {
	const candidates = [process.env.OPENCODE_UA_VERSION?.trim(), offered?.trim()];
	for (const candidate of candidates) {
		if (
			candidate &&
			/^\d+\.\d+\.\d+$/.test(candidate) &&
			compareSemver(candidate, OPENCODE_MIN_UA_VERSION) >= 0
		) {
			return candidate;
		}
	}
	return OPENCODE_MIN_UA_VERSION;
}

/** `opencode/latest/<version>/<client>` */
export function buildOpenCodeUserAgent(client: string, offeredVersion?: string): string {
	return `opencode/latest/${getOpenCodeClientVersion(offeredVersion)}/${sanitizeOpenCodeClientSlug(client)}`;
}
