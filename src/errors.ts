/**
 * Typed errors + gateway-response classification for OpenCode Console.
 * Updated for late-2026 error shapes (IP abuse blocks, daily free-usage
 * exhaustion, v2 version requirement, and non-`-free` free IDs like `big-pickle`).
 */

export type OpenCodeErrorCode =
	/** Your request lacked the client/transport shape the free tier requires. */
	| "free_tier_rejected"
	/** OpenCode blocked the caller's IP / network range (common on datacenter IPs). */
	| "ip_blocked"
	/** Declared UA version is below the gateway's required floor. */
	| "upgrade_required"
	/** Invalid or rejected credential. */
	| "invalid_credential"
	/** Expired Console API key. */
	| "expired_credential"
	/** Daily/quota free-tier allowance exhausted (fail fast so 9router falls back). */
	| "free_usage_exceeded"
	/** Transient upstream rate limit (safe to retry). */
	| "rate_limited"
	/** Local request validation error (no network call made). */
	| "invalid_request"
	/** Anything else; `status` and truncated body are preserved. */
	| "gateway_error";

export class OpenCodeFreeError extends Error {
	readonly code: OpenCodeErrorCode;
	readonly status: number | undefined;
	/** First 300 chars of the raw gateway body, for logs and debugging. */
	readonly detail: string | undefined;

	constructor(code: OpenCodeErrorCode, message: string, status?: number, detail?: string) {
		super(message);
		this.name = "OpenCodeFreeError";
		this.code = code;
		this.status = status;
		this.detail = detail;
	}
}

function shortenDetail(body: string): string {
	const trimmed = body.trim();
	return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}

/** Map an `OpenCodeErrorCode` to a valid HTTP status code for proxy responses. */
export function errorCodeToHttpStatus(code: OpenCodeErrorCode, fallbackStatus?: number): number {
	switch (code) {
		case "invalid_request":
			return 400;
		case "invalid_credential":
		case "expired_credential":
			return 401;
		case "free_tier_rejected":
		case "ip_blocked":
			return 403;
		case "upgrade_required":
			return 426;
		case "rate_limited":
		case "free_usage_exceeded":
			return 429;
		case "gateway_error":
			return fallbackStatus !== undefined && fallbackStatus >= 400 && fallbackStatus <= 599
				? fallbackStatus
				: 502;
	}
}

/** Matches upstream's verbatim verdict on a stale/invalid credential. */
export function isOpenCodeStaleCredentialError(text: string): boolean {
	return /Upstream request failed: Invalid credential/i.test(text);
}

/** Free models whose IDs do not end in `-free` (as of Dec 2026). */
export const DEFAULT_FREE_MODELS_WITHOUT_SUFFIX: ReadonlySet<string> = new Set(["big-pickle"]);

/**
 * True for models ending in `-free`, known free IDs without `-free` (e.g.
 * `big-pickle`), or any ID in the provided live catalog set.
 */
export function isFreeOpenCodeModelId(modelId: string, extraFreeIds?: ReadonlySet<string>): boolean {
	if (!modelId) return false;
	if (/-free$/i.test(modelId)) return true;
	if (DEFAULT_FREE_MODELS_WITHOUT_SUFFIX.has(modelId)) return true;
	if (extraFreeIds?.has(modelId)) return true;
	return false;
}

/**
 * Classify a non-OK gateway response into a typed, actionable error.
 */
export function classifyGatewayError(status: number, body: string): OpenCodeFreeError {
	let parsed: any;
	try {
		parsed = JSON.parse(body);
	} catch {
		parsed = undefined;
	}
	const errorType = typeof parsed?.error?.type === "string" ? parsed.error.type : undefined;
	const errorCode = typeof parsed?.error?.code === "string" ? parsed.error.code : undefined;
	const detail = shortenDetail(body);

	if (
		/detected abusive traffic from this IP|Detect Abuse Traffic|free models aren't available from your current network/i.test(
			body,
		)
	) {
		return new OpenCodeFreeError(
			"ip_blocked",
			"OpenCode blocked free-tier access from this IP/network (common on cloud/datacenter hosts like Railway). " +
				"Use an official OpenCode Console or Go API key (set OPENCODE_API_KEY), or let 9router fall back to another provider.",
			403,
			detail,
		);
	}
	if (
		/Free usage exceeded|Free usage limit reached|used today'?s free messages|daily.*free.*limit/i.test(
			body,
		)
	) {
		return new OpenCodeFreeError(
			"free_usage_exceeded",
			"OpenCode free-tier usage limit reached. Failing fast so 9router can fall back to another provider, " +
				"or configure OPENCODE_API_KEY (Console / Go).",
			429,
			detail,
		);
	}
	if (errorType === "FreeTierError" || /free tier can only be used from within OpenCode/i.test(body)) {
		return new OpenCodeFreeError(
			"free_tier_rejected",
			"OpenCode's gateway rejected this request under its free-tier client checks (403). " +
				"As of late 2026, OpenCode documents free-tier chat models as OpenCode-client-only and also inspects transport/TLS characteristics (Node.js differs from Bun). " +
				"For reliable API access from Railway / 9router / Hermes, configure OPENCODE_API_KEY (Console or OpenCode Go).",
			403,
			detail,
		);
	}
	if (errorType === "UpgradeRequired" || /UpgradeRequired|OpenCode \d[\d.]* or newer required/i.test(body)) {
		return new OpenCodeFreeError(
			"upgrade_required",
			"OpenCode's gateway requires a newer OpenCode-compatible client version " +
				"(default floor 2.6.4). Set OPENCODE_UA_VERSION to a higher dotted semver (e.g. 2.7.0) until this package updates.",
			status || 426,
			detail,
		);
	}
	if (errorCode === "api_key_expired" || /API key has expired/i.test(body)) {
		return new OpenCodeFreeError(
			"expired_credential",
			"The OpenCode API key you supplied has expired. Renew OPENCODE_API_KEY or omit it for keyless mode.",
			status || 401,
			detail,
		);
	}
	if (isOpenCodeStaleCredentialError(body)) {
		return new OpenCodeFreeError(
			"invalid_credential",
			"The supplied credential was rejected upstream. Verify OPENCODE_API_KEY or omit it for keyless free-tier mode.",
			status || 401,
			detail,
		);
	}
	if (status === 429 || /rate.?limit|slow down/i.test(body)) {
		return new OpenCodeFreeError(
			"rate_limited",
			`OpenCode rate limit hit (429). ${detail}`,
			429,
			detail,
		);
	}
	if (status === 401) {
		return new OpenCodeFreeError(
			"invalid_credential",
			`OpenCode authentication failed (401): ${detail}`,
			401,
			detail,
		);
	}
	return new OpenCodeFreeError(
		"gateway_error",
		`OpenCode gateway error (${status}): ${detail}`,
		status,
		detail,
	);
}
