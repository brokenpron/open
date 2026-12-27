/**
 * Host-agent-facing types, structurally compatible with OpenAI chat-completions
 * shapes so gateways (9router) and agents (Hermes) pass payloads through with
 * minimal or zero adaptation.
 */

export type ChatContentPart =
	| { type: "text"; text: string }
	| { type: "image_url"; image_url: { url: string; detail?: string | undefined } }
	| Record<string, unknown>;

export interface ChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null | ChatContentPart[];
	name?: string | undefined;
	/** Required for `role: "tool"` — the id of the tool call being answered. */
	tool_call_id?: string | undefined;
	/** Assistant tool calls in standard OpenAI wire shape. */
	tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] | undefined;
}

/** Flat, host-friendly form of a completed tool call. */
export interface ToolCall {
	/** Upstream-assigned tool-call id (echoed back with `role: "tool"`). */
	id: string;
	name: string;
	arguments: string;
	type: "function";
}

export interface Tool {
	type: "function";
	function: {
		name: string;
		description?: string | undefined;
		/** JSON schema for the tool's parameters. */
		parameters?: Record<string, unknown> | undefined;
	};
}

export interface ChatRequest {
	/** Model id, e.g. `deepseek-v4.1-flash-free` or `big-pickle`. */
	model: string;
	/** Optional host system prompt. Prepended before `messages` when provided. */
	system?: string | undefined;
	messages: ChatMessage[];
	/**
	 * Host agent's real tools. Required to include `read` in keyless free-tier
	 * mode; optional in authenticated mode (`apiKey` configured).
	 */
	tools?: Tool[] | undefined;
	/** Standard OpenAI optional sampling/routing parameters forwarded upstream. */
	temperature?: number | undefined;
	top_p?: number | undefined;
	max_tokens?: number | undefined;
	max_completion_tokens?: number | undefined;
	stop?: string | string[] | undefined;
	tool_choice?: string | Record<string, unknown> | undefined;
	reasoning_effort?: string | undefined;
	presence_penalty?: number | undefined;
	frequency_penalty?: number | undefined;
	response_format?: Record<string, unknown> | undefined;
	stream_options?: { include_usage?: boolean | undefined } | undefined;
	/** Whole-request timeout in ms, default 120_000. */
	timeoutMs?: number | undefined;
	/** AbortSignal from the host (cancels the request and the stream). */
	signal?: AbortSignal | undefined;
}

export type StreamEvent =
	| { type: "text"; delta: string }
	| { type: "reasoning"; delta: string }
	/** Emitted once per complete tool call, after its arguments finish streaming. */
	| { type: "tool_call"; call: ToolCall }
	/** Terminal event. `usage` is present only when the gateway included it. */
	| { type: "done"; finishReason: string | null; usage?: ChatResult["usage"] | undefined };

export interface ChatResult {
	text: string;
	reasoning: string;
	toolCalls: ToolCall[];
	finishReason: string | null;
	/** Present only when the gateway includes a usage object. */
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
	};
}

export interface ClientOptions {
	/**
	 * Client label used in `opencode/latest/<version>/<client>` and
	 * `x-opencode-client`. Default: `"opencode-free"`.
	 */
	client?: string | undefined;
	/**
	 * Client dotted semver. Values below `OPENCODE_MIN_UA_VERSION` (2.6.4)
	 * are clamped up. Env override: `OPENCODE_UA_VERSION` (may only raise).
	 */
	clientVersion?: string | undefined;
	/**
	 * Optional OpenCode Console / Go API key. When omitted, requests run
	 * anonymously (keyless free-tier mode, no Authorization header).
	 * When provided, enables official authenticated Console/Go access
	 * (paid or Go models, tool-less requests allowed).
	 */
	apiKey?: string | undefined;
	/** Skip local free-model-id validation in keyless mode. Default: false. */
	skipFreeModelCheck?: boolean | undefined;
	/** Extra free model IDs (e.g. discovered from `OpenCodeCatalog`). */
	extraFreeModelIds?: Iterable<string> | undefined;
	/** Injectable fetch (tests / non-node hosts). Default: globalThis.fetch. */
	fetchImpl?: typeof fetch | undefined;
	/**
	 * Base URL override.
	 * Default: `https://opencode.ai/inference/openai/v1`
	 * OpenCode Go: `https://opencode.ai/inference/go/openai/v1`
	 */
	baseUrl?: string | undefined;
	/** Attempts for retryable gateway failures (transient 429 / 5xx). Default: 5. */
	maxAttempts?: number | undefined;
	/** Base for linear retry backoff in ms (attempt * retryBackoffMs). Default: 1200. */
	retryBackoffMs?: number | undefined;
}

export type ConversationId = string;
