/**
 * OpenCode Console client.
 *
 * Supports two clean modes:
 * - Keyless mode (default, no `apiKey`): targets free-tier models, sends no
 *   Authorization header, declares OpenCode v2 UA + `x-opencode-client` +
 *   four pinned `ses_...` session headers, always streams, requires a real
 *   `read` tool. (Note: OpenCode restricts free models to the official client
 *   and may reject Node.js/datacenter traffic with 403.)
 * - Authenticated mode (`apiKey` provided): official OpenCode Console / Go
 *   API access with `Authorization: Bearer <apiKey>`. Allows paid/Go models
 *   and tool-less requests.
 */
import { buildOpenCodeUserAgent, sanitizeOpenCodeClientSlug } from "./identity.js";
import { getOpenCodeSessionId } from "./session.js";
import { SseParser } from "./stream.js";
import {
	classifyGatewayError,
	isFreeOpenCodeModelId,
	OpenCodeFreeError,
	type OpenCodeErrorCode,
} from "./errors.js";
import type { ChatMessage, ChatRequest, ChatResult, ClientOptions, StreamEvent, ToolCall } from "./types.js";

const DEFAULT_BASE_URL = "https://opencode.ai/inference/openai/v1";
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const NON_RETRYABLE_ERROR_CODES = new Set<OpenCodeErrorCode>([
	"free_usage_exceeded",
	"ip_blocked",
	"free_tier_rejected",
	"upgrade_required",
	"invalid_credential",
	"expired_credential",
	"invalid_request",
]);
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BACKOFF_MS = 1200;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_RETRY_AFTER_MS = 15_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("Aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function parseRetryAfterMs(header: string | null): number | undefined {
	if (!header) return undefined;
	const trimmed = header.trim();
	if (/^\d+(\.\d+)?$/.test(trimmed)) {
		const ms = Math.round(Number(trimmed) * 1000);
		return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
	}
	const dateMs = Date.parse(trimmed);
	if (Number.isFinite(dateMs)) {
		const delta = dateMs - Date.now();
		return delta > 0 ? Math.min(delta, MAX_RETRY_AFTER_MS) : 0;
	}
	return undefined;
}

function combineSignals(
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
): AbortSignal | undefined {
	if (timeoutMs === undefined) return signal;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	if (!signal) return timeoutSignal;
	if (signal.aborted) return signal;
	if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeoutSignal]);
	const controller = new AbortController();
	const onSignalAbort = () => controller.abort(signal.reason);
	const onTimeoutAbort = () => controller.abort(timeoutSignal.reason);
	signal.addEventListener("abort", onSignalAbort, { once: true });
	timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true });
	controller.signal.addEventListener(
		"abort",
		() => {
			signal.removeEventListener("abort", onSignalAbort);
			timeoutSignal.removeEventListener("abort", onTimeoutAbort);
		},
		{ once: true },
	);
	return controller.signal;
}

/** One stable OpenCode Console session, bound to a host conversation key. */
export class Conversation {
	readonly sessionId: string;

	constructor(
		private readonly host: OpenCodeFreeClient,
		readonly key: string | undefined,
	) {
		this.sessionId = getOpenCodeSessionId(key);
	}

	stream(request: ChatRequest): AsyncGenerator<StreamEvent, void, unknown> {
		return this.host._execute(request, this.sessionId);
	}

	async chat(request: ChatRequest): Promise<ChatResult> {
		const text: string[] = [];
		const reasoning: string[] = [];
		const toolCalls: ToolCall[] = [];
		let finishReason: string | null = null;
		let usage: ChatResult["usage"] | undefined;
		for await (const event of this.host._execute(request, this.sessionId)) {
			switch (event.type) {
				case "text":
					text.push(event.delta);
					break;
				case "reasoning":
					reasoning.push(event.delta);
					break;
				case "tool_call":
					toolCalls.push(event.call);
					break;
				case "done":
					finishReason = event.finishReason;
					usage = event.usage;
					break;
			}
		}
		return {
			text: text.join(""),
			reasoning: reasoning.join(""),
			toolCalls,
			finishReason,
			...(usage !== undefined ? { usage } : {}),
		};
	}
}

export class OpenCodeFreeClient {
	readonly #clientLabel: string;
	readonly #clientSlug: string;
	readonly #offeredVersion: string | undefined;
	readonly #apiKey: string | undefined;
	readonly #skipFreeModelCheck: boolean;
	#extraFreeModelIds: Set<string> | undefined;
	readonly #baseUrl: string;
	readonly #fetchImpl: typeof fetch;
	readonly #maxAttempts: number;
	readonly #backoffMs: number;

	constructor(options: ClientOptions = {}) {
		this.#clientLabel = options.client?.trim() || "opencode-free";
		this.#clientSlug = sanitizeOpenCodeClientSlug(this.#clientLabel);
		this.#offeredVersion = options.clientVersion?.trim() || undefined;
		this.#apiKey = options.apiKey?.trim() || undefined;
		this.#skipFreeModelCheck = options.skipFreeModelCheck ?? false;
		this.#extraFreeModelIds = options.extraFreeModelIds
			? new Set(options.extraFreeModelIds)
			: undefined;
		this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
		this.#fetchImpl =
			options.fetchImpl ?? ((...args) => globalThis.fetch(...(args as Parameters<typeof fetch>)));
		this.#maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
		this.#backoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_BACKOFF_MS);
	}

	get endpoint(): string {
		return `${this.#baseUrl}/chat/completions`;
	}

	get authenticated(): boolean {
		return this.#apiKey !== undefined;
	}

	/** Update the set of catalog-verified free model IDs (e.g. after refresh). */
	setExtraFreeModelIds(ids: Iterable<string>): void {
		this.#extraFreeModelIds = new Set(ids);
	}

	conversation(key?: string): Conversation {
		return new Conversation(this, key);
	}

	/** @internal Shared execution used by Conversation. */
	async *_execute(
		request: ChatRequest,
		sessionId: string,
	): AsyncGenerator<StreamEvent, void, unknown> {
		this.#validate(request);

		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json",
			"User-Agent": buildOpenCodeUserAgent(this.#clientLabel, this.#offeredVersion),
			"x-opencode-client": this.#clientSlug,
		};
		for (const name of [
			"x-opencode-session",
			"x-opencode-session-id",
			"x-session-id",
			"x-session-affinity",
		]) {
			headers[name] = sessionId;
		}
		if (this.#apiKey) {
			headers.Authorization = `Bearer ${this.#apiKey}`;
		}

		const messages: ChatMessage[] = [];
		if (request.system !== undefined) messages.push({ role: "system", content: request.system });
		messages.push(...request.messages);

		const body: Record<string, unknown> = {
			model: request.model,
			messages,
			stream: true,
		};
		if (request.tools !== undefined && request.tools.length > 0) {
			body.tools = request.tools;
		}
		if (request.temperature !== undefined) body.temperature = request.temperature;
		if (request.top_p !== undefined) body.top_p = request.top_p;
		if (request.max_tokens !== undefined) body.max_tokens = request.max_tokens;
		if (request.max_completion_tokens !== undefined) {
			body.max_completion_tokens = request.max_completion_tokens;
		}
		if (request.stop !== undefined) body.stop = request.stop;
		if (request.tool_choice !== undefined) body.tool_choice = request.tool_choice;
		if (request.reasoning_effort !== undefined) body.reasoning_effort = request.reasoning_effort;
		if (request.presence_penalty !== undefined) body.presence_penalty = request.presence_penalty;
		if (request.frequency_penalty !== undefined) body.frequency_penalty = request.frequency_penalty;
		if (request.response_format !== undefined) body.response_format = request.response_format;
		if (request.stream_options !== undefined) body.stream_options = request.stream_options;

		const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const signal = combineSignals(timeoutMs, request.signal);

		const res = await this.#requestWithRetries(headers, body, signal);
		yield* this.#streamResponse(res);
	}

	#validate(request: ChatRequest): void {
		if (!request.model) {
			throw new OpenCodeFreeError("invalid_request", "`model` is required.");
		}
		if (
			!this.#apiKey &&
			!this.#skipFreeModelCheck &&
			!isFreeOpenCodeModelId(request.model, this.#extraFreeModelIds)
		) {
			throw new OpenCodeFreeError(
				"invalid_request",
				`\`${request.model}\` is not recognized as a free model id. Free models typically end in \`-free\` or appear in the live catalog (e.g. \`deepseek-v4.1-flash-free\`, \`big-pickle\`, \`hy4-flash-free\`). ` +
					"Paid models require OPENCODE_API_KEY.",
			);
		}
		if (!Array.isArray(request.messages)) {
			throw new OpenCodeFreeError("invalid_request", "`messages` must be an array.");
		}
		if (!this.#apiKey) {
			const tools = request.tools ?? [];
			const hasReadTool = tools.some((t) => t?.type === "function" && t.function?.name === "read");
			if (!hasReadTool) {
				throw new OpenCodeFreeError(
					"invalid_request",
					"The keyless free-tier gate requires agent-shaped requests: `tools` must include at least one real tool named `read` (or enable read_file aliasing in server.mjs when your agent supplies `read_file`). " +
						"For tool-less/standard requests, set OPENCODE_API_KEY (Console or OpenCode Go). This module deliberately does not forge placeholder tools or embed OpenCode's prompt fingerprint.",
				);
			}
		}
	}

	async #requestWithRetries(
		headers: Record<string, string>,
		body: unknown,
		signal: AbortSignal | undefined,
	): Promise<Response> {
		let lastError: unknown = new OpenCodeFreeError(
			"gateway_error",
			"request failed with no attempts recorded",
		);
		for (let attempt = 1; attempt <= this.#maxAttempts; attempt++) {
			try {
				const res = await this.#fetchImpl(this.endpoint, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
					...(signal !== undefined ? { signal } : {}),
				});
				if (res.ok) return res;
				const text = await res.text();
				const classified = classifyGatewayError(res.status, text);
				if (
					RETRYABLE_STATUS.has(res.status) &&
					!NON_RETRYABLE_ERROR_CODES.has(classified.code) &&
					attempt < this.#maxAttempts
				) {
					lastError = classified;
					const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
					await sleep(retryAfterMs ?? this.#backoffMs * attempt, signal);
					continue;
				}
				throw classified;
			} catch (error) {
				if (error instanceof OpenCodeFreeError) throw error;
				if (signal?.aborted) throw error;
				lastError = error;
				if (attempt < this.#maxAttempts) {
					await sleep(this.#backoffMs * attempt, signal);
					continue;
				}
			}
		}
		throw lastError;
	}

	async *#streamResponse(res: Response): AsyncGenerator<StreamEvent, void, unknown> {
		if (!res.body) {
			throw new OpenCodeFreeError("gateway_error", "gateway returned an empty response body");
		}
		const decoder = new TextDecoder();
		const events: StreamEvent[] = [];
		let finishReason: string | null = null;
		let usage: ChatResult["usage"] | undefined;
		let inStreamError: OpenCodeFreeError | undefined;
		let streamDone = false;

		const parser = new SseParser({
			onText: (delta) => events.push({ type: "text", delta }),
			onReasoning: (delta) => events.push({ type: "reasoning", delta }),
			onToolCall: (call) =>
				events.push({
					type: "tool_call",
					call: { id: call.id, name: call.name, arguments: call.arguments, type: "function" },
				}),
			onFinishReason: (reason) => {
				finishReason = reason;
			},
			onUsage: (u) => {
				usage = u as ChatResult["usage"];
			},
			onError: (error) => {
				inStreamError = classifyGatewayError(0, JSON.stringify({ error }));
			},
		});
		const reader = res.body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					streamDone = true;
					break;
				}
				events.length = 0;
				inStreamError = undefined;
				parser.feed(decoder.decode(value, { stream: true }));
				if (inStreamError) throw inStreamError;
				for (const event of events) yield event;
			}
			events.length = 0;
			inStreamError = undefined;
			const tail = decoder.decode();
			if (tail) parser.feed(tail);
			parser.end();
			if (inStreamError) throw inStreamError;
			for (const event of events) yield event;
			yield { type: "done", finishReason, ...(usage !== undefined ? { usage } : {}) };
		} finally {
			if (!streamDone) {
				await reader.cancel().catch(() => {});
			}
			reader.releaseLock();
		}
	}
}
