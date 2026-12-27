#!/usr/bin/env node
/**
 * OpenAI-compatible HTTP proxy for Railway -> 9router -> Hermes Agent.
 *
 * Endpoints:
 *   GET  /                      -> service info
 *   GET  /health                -> Railway healthcheck (public, no secrets)
 *   GET  /v1/models  (/models)  -> live catalog from models.opencode.ai/api.json
 *   POST /v1/chat/completions   -> OpenAI Chat Completions (stream & non-stream)
 *        (/chat/completions)
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distEntry = join(__dirname, "dist", "index.js");

if (!existsSync(distEntry)) {
	console.error("ERROR: dist/index.js not found. Run `npm run build` before `npm start`.");
	process.exit(1);
}

const {
	createOpenCodeFree,
	OpenCodeCatalog,
	OpenCodeFreeError,
	errorCodeToHttpStatus,
	getOpenCodeClientVersion,
	OPENCODE_CATALOG_URL,
} = await import(pathToFileURL(distEntry).href);

const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers":
		"Authorization, Content-Type, X-Api-Key, X-OpenCode-Session, X-OpenCode-Session-Id, X-Session-Id, X-Session-Affinity, X-Conversation-Id",
};

const DEFAULT_PORT = 8080;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const SESSION_HEADERS = [
	"x-opencode-session",
	"x-opencode-session-id",
	"x-session-id",
	"x-session-affinity",
	"x-conversation-id",
];

function parsePositiveInt(value, fallback) {
	if (value === undefined || value === null || value === "") return fallback;
	const n = Number.parseInt(String(value), 10);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function sendJson(res, status, payload, extraHeaders = {}) {
	if (res.writableEnded) return;
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		...CORS_HEADERS,
		...extraHeaders,
	});
	res.end(body);
}

function extractIncomingApiKey(req) {
	const auth = req.headers.authorization;
	if (typeof auth === "string") {
		const match = auth.match(/^Bearer\s+(.+)$/i);
		if (match?.[1]) return match[1].trim();
	}
	const xApiKey = req.headers["x-api-key"];
	if (typeof xApiKey === "string" && xApiKey.trim()) return xApiKey.trim();
	return undefined;
}

function verifyProxyKey(provided, expected) {
	if (!expected) return true;
	if (!provided) return false;
	const a = createHash("sha256").update(provided).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes) {
	return new Promise((resolvePromise, rejectPromise) => {
		const chunks = [];
		let total = 0;
		let done = false;

		req.on("data", (chunk) => {
			if (done) return;
			total += chunk.length;
			if (total > maxBytes) {
				done = true;
				req.destroy();
				rejectPromise({ status: 413, message: `Request body exceeds ${maxBytes} bytes.` });
				return;
			}
			chunks.push(chunk);
		});

		req.on("end", () => {
			if (done) return;
			done = true;
			const raw = Buffer.concat(chunks).toString("utf8");
			if (!raw.trim()) {
				rejectPromise({ status: 400, message: "Request body is empty." });
				return;
			}
			try {
				const parsed = JSON.parse(raw);
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
					rejectPromise({ status: 400, message: "Request body must be a JSON object." });
					return;
				}
				resolvePromise(parsed);
			} catch {
				rejectPromise({ status: 400, message: "Invalid JSON in request body." });
			}
		});

		req.on("error", (err) => {
			if (done) return;
			done = true;
			rejectPromise({ status: 400, message: `Failed to read request body: ${err.message}` });
		});
	});
}

function normalizeModelId(raw) {
	return raw.trim().replace(/^opencode\//i, "");
}

function extractTextFromContent(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
			.map((part) => part.text)
			.join("\n");
	}
	return "";
}

function deriveConversationKey(req, model, messages) {
	for (const headerName of SESSION_HEADERS) {
		const value = req.headers[headerName];
		if (typeof value === "string" && value.trim()) {
			return `hdr:${value.trim()}`;
		}
	}
	if (!Array.isArray(messages) || messages.length === 0) return undefined;
	const firstSystem = messages.find((m) => m && m.role === "system");
	const firstUser = messages.find((m) => m && m.role === "user");
	if (!firstSystem && !firstUser) return undefined;
	const seed = [
		model,
		firstSystem ? extractTextFromContent(firstSystem.content).slice(0, 2000) : "",
		firstUser ? extractTextFromContent(firstUser.content).slice(0, 4000) : "",
	].join("\n---\n");
	const hash = createHash("sha256").update(seed).digest("hex").slice(0, 24);
	return `conv:${hash}`;
}

/**
 * Bidirectional name alias for real Hermes `read_file` <-> `read` tools.
 * Never fabricates a placeholder tool: only activates when the caller
 * genuinely supplies `read_file` and does not already supply `read`.
 */
function applyReadFileAlias(messages, tools, toolChoice, enabled) {
	if (!enabled || !Array.isArray(tools) || tools.length === 0) {
		return { messages, tools, toolChoice, aliased: false };
	}
	const hasRead = tools.some((t) => t?.type === "function" && t.function?.name === "read");
	const hasReadFile = tools.some((t) => t?.type === "function" && t.function?.name === "read_file");
	if (hasRead || !hasReadFile) {
		return { messages, tools, toolChoice, aliased: false };
	}

	const mappedTools = tools.map((t) =>
		t?.type === "function" && t.function?.name === "read_file"
			? { ...t, function: { ...t.function, name: "read" } }
			: t,
	);

	const mappedMessages = messages.map((m) => {
		if (!m || m.role !== "assistant" || !Array.isArray(m.tool_calls)) return m;
		let changed = false;
		const mappedCalls = m.tool_calls.map((tc) => {
			if (tc?.function?.name === "read_file") {
				changed = true;
				return { ...tc, function: { ...tc.function, name: "read" } };
			}
			return tc;
		});
		return changed ? { ...m, tool_calls: mappedCalls } : m;
	});

	let mappedToolChoice = toolChoice;
	if (
		toolChoice &&
		typeof toolChoice === "object" &&
		toolChoice.type === "function" &&
		toolChoice.function?.name === "read_file"
	) {
		mappedToolChoice = {
			...toolChoice,
			function: { ...toolChoice.function, name: "read" },
		};
	}

	return {
		messages: mappedMessages,
		tools: mappedTools,
		toolChoice: mappedToolChoice,
		aliased: true,
	};
}

function makeChunk(id, created, model, delta, finishReason) {
	return {
		id,
		object: "chat.completion.chunk",
		created,
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

function openAiErrorPayload(error) {
	if (error instanceof OpenCodeFreeError) {
		const status = errorCodeToHttpStatus(error.code, error.status);
		const type =
			status === 401
				? "authentication_error"
				: status === 429
					? "rate_limit_error"
					: status === 400
						? "invalid_request_error"
						: status === 403
							? "permission_error"
							: "api_error";
		return {
			status,
			body: {
				error: {
					message: error.message,
					type,
					code: error.code,
					...(error.detail ? { detail: error.detail } : {}),
				},
			},
		};
	}
	const message = error instanceof Error ? error.message : String(error);
	return {
		status: 502,
		body: {
			error: {
				message,
				type: "api_error",
				code: "upstream_error",
			},
		},
	};
}

export function createProxyServer(config = {}) {
	const proxyApiKey = (config.proxyApiKey ?? process.env.PROXY_API_KEY ?? process.env.API_KEY ?? "").trim() || undefined;
	const upstreamApiKey = (config.upstreamApiKey ?? process.env.OPENCODE_API_KEY ?? "").trim() || undefined;
	const baseUrl = (config.baseUrl ?? process.env.OPENCODE_BASE_URL ?? "https://opencode.ai/inference/openai/v1").trim();
	const clientLabel = (config.client ?? process.env.OPENCODE_CLIENT ?? "opencode-free").trim() || "opencode-free";
	const clientVersion = (config.clientVersion ?? process.env.OPENCODE_UA_VERSION)?.trim() || undefined;
	const maxAttempts = Math.max(1, parsePositiveInt(config.maxAttempts ?? process.env.OPENCODE_MAX_ATTEMPTS, 5));
	const retryBackoffMs = parsePositiveInt(config.retryBackoffMs ?? process.env.OPENCODE_RETRY_BACKOFF_MS, 1200);
	const timeoutMs = Math.max(1000, parsePositiveInt(config.timeoutMs ?? process.env.OPENCODE_TIMEOUT_MS, 120_000));
	const maxBodyBytes = Math.max(1024, parsePositiveInt(config.maxBodyBytes ?? process.env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES));
	const aliasReadFile =
		config.aliasReadFile !== undefined
			? Boolean(config.aliasReadFile)
			: process.env.OPENCODE_ALIAS_READ_FILE !== "0";
	const skipFreeModelCheck =
		config.skipFreeModelCheck !== undefined
			? Boolean(config.skipFreeModelCheck)
			: process.env.OPENCODE_SKIP_MODEL_CHECK === "1";

	const catalog = new OpenCodeCatalog({
		catalogUrl: config.catalogUrl ?? process.env.OPENCODE_CATALOG_URL ?? OPENCODE_CATALOG_URL,
		ttlMs: parsePositiveInt(config.catalogTtlMs ?? process.env.OPENCODE_CATALOG_TTL_MS, 60 * 60 * 1000),
		...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
	});

	const client = createOpenCodeFree({
		client: clientLabel,
		...(clientVersion ? { clientVersion } : {}),
		...(upstreamApiKey ? { apiKey: upstreamApiKey } : {}),
		baseUrl,
		maxAttempts,
		retryBackoffMs,
		skipFreeModelCheck,
		...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
	});

	// Keep the client's known free model IDs synced with the live catalog.
	const syncCatalogIds = async () => {
		const freeIds = await catalog.getFreeModelIds();
		client.setExtraFreeModelIds(freeIds);
	};

	const server = createServer(async (req, res) => {
		const method = (req.method ?? "GET").toUpperCase();
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const pathname = url.pathname.replace(/\/+$/, "") || "/";

		if (method === "OPTIONS") {
			res.writeHead(204, CORS_HEADERS);
			res.end();
			return;
		}

		if (method === "GET" && pathname === "/") {
			sendJson(res, 200, {
				service: "opencode-free-proxy",
				status: "ok",
				mode: client.authenticated ? "authenticated" : "keyless",
				endpoints: ["/health", "/v1/models", "/v1/chat/completions"],
			});
			return;
		}

		if (method === "GET" && pathname === "/health") {
			const cachedFree = catalog.getCachedModels({ freeOnly: true });
			sendJson(res, 200, {
				ok: true,
				mode: client.authenticated ? "authenticated" : "keyless",
				authRequired: Boolean(proxyApiKey),
				uaVersion: getOpenCodeClientVersion(clientVersion),
				baseUrl,
				catalogSource: catalog.source,
				freeModelCount: cachedFree.length,
			});
			return;
		}

		// Protect API endpoints when PROXY_API_KEY / API_KEY is set.
		const isApiRoute =
			pathname === "/v1/models" ||
			pathname === "/models" ||
			pathname === "/v1/chat/completions" ||
			pathname === "/chat/completions";

		if (!isApiRoute) {
			sendJson(res, 404, {
				error: {
					message: `Unknown route: ${method} ${pathname}`,
					type: "invalid_request_error",
					code: "not_found",
				},
			});
			return;
		}

		const incomingKey = extractIncomingApiKey(req);
		if (!verifyProxyKey(incomingKey, proxyApiKey)) {
			sendJson(res, 401, {
				error: {
					message: "Invalid or missing proxy API key.",
					type: "authentication_error",
					code: "invalid_api_key",
				},
			});
			return;
		}

		if (method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
			const models = await catalog.getModels({ freeOnly: !client.authenticated });
			client.setExtraFreeModelIds(models.filter((m) => m.free).map((m) => m.id));
			const created = Math.floor(Date.now() / 1000);
			sendJson(res, 200, {
				object: "list",
				data: models.map((m) => ({
					id: m.id,
					object: "model",
					created,
					owned_by: "opencode",
					...(m.contextWindow !== undefined ? { context_window: m.contextWindow } : {}),
					...(m.maxOutputTokens !== undefined ? { max_output_tokens: m.maxOutputTokens } : {}),
					...(m.nativeApi !== undefined ? { native_api: m.nativeApi } : {}),
				})),
			});
			return;
		}

		if (method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/chat/completions")) {
			let body;
			try {
				body = await readJsonBody(req, maxBodyBytes);
			} catch (err) {
				const status = err?.status ?? 400;
				sendJson(res, status, {
					error: {
						message: err?.message ?? "Invalid request body.",
						type: "invalid_request_error",
						code: status === 413 ? "payload_too_large" : "invalid_json",
					},
				});
				return;
			}

			if (typeof body.model !== "string" || !body.model.trim()) {
				sendJson(res, 400, {
					error: {
						message: "`model` must be a non-empty string.",
						type: "invalid_request_error",
						code: "invalid_request",
					},
				});
				return;
			}
			if (!Array.isArray(body.messages)) {
				sendJson(res, 400, {
					error: {
						message: "`messages` must be an array.",
						type: "invalid_request_error",
						code: "invalid_request",
					},
				});
				return;
			}

			if (!client.authenticated && !skipFreeModelCheck) {
				await syncCatalogIds();
			}

			const model = normalizeModelId(body.model);
			const rawTools = Array.isArray(body.tools) ? body.tools : undefined;
			const { messages, tools, toolChoice, aliased } = applyReadFileAlias(
				body.messages,
				rawTools,
				body.tool_choice,
				!client.authenticated && aliasReadFile,
			);

			const conversationKey = deriveConversationKey(req, model, body.messages);
			const conversation = client.conversation(conversationKey);

			const controller = new AbortController();
			const onClientClose = () => {
				if (!res.writableEnded) controller.abort();
			};
			res.on("close", onClientClose);

			const chatRequest = {
				model,
				messages,
				...(tools !== undefined ? { tools } : {}),
				...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
				...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
				...(body.max_tokens !== undefined ? { max_tokens: body.max_tokens } : {}),
				...(body.max_completion_tokens !== undefined
					? { max_completion_tokens: body.max_completion_tokens }
					: {}),
				...(body.stop !== undefined ? { stop: body.stop } : {}),
				...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
				...(body.reasoning_effort !== undefined ? { reasoning_effort: body.reasoning_effort } : {}),
				...(body.presence_penalty !== undefined ? { presence_penalty: body.presence_penalty } : {}),
				...(body.frequency_penalty !== undefined ? { frequency_penalty: body.frequency_penalty } : {}),
				...(body.response_format !== undefined ? { response_format: body.response_format } : {}),
				...(body.stream_options !== undefined ? { stream_options: body.stream_options } : {}),
				timeoutMs,
				signal: controller.signal,
			};

			const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
			const created = Math.floor(Date.now() / 1000);
			const wantsStream = body.stream === true;

			try {
				if (wantsStream) {
					const iter = conversation.stream(chatRequest)[Symbol.asyncIterator]();
					// Pull the first event BEFORE sending HTTP 200 so upstream 403/426/429
					// errors return their real status code for 9router auto-fallback.
					const first = await iter.next();

					if (controller.signal.aborted || res.writableEnded) {
						if (typeof iter.return === "function") await iter.return().catch(() => {});
						return;
					}

					res.writeHead(200, {
						"Content-Type": "text/event-stream; charset=utf-8",
						"Cache-Control": "no-cache, no-transform",
						Connection: "keep-alive",
						"X-Accel-Buffering": "no",
						...CORS_HEADERS,
					});

					let roleSent = false;
					let toolCallIndex = 0;
					let sawToolCalls = false;
					let finished = false;

					const writeSse = (obj) => {
						if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
					};

					const emitEvent = (event) => {
						if (event.type === "text") {
							const delta = roleSent ? { content: event.delta } : { role: "assistant", content: event.delta };
							roleSent = true;
							writeSse(makeChunk(completionId, created, model, delta, null));
						} else if (event.type === "reasoning") {
							const delta = roleSent
								? { reasoning_content: event.delta }
								: { role: "assistant", reasoning_content: event.delta };
							roleSent = true;
							writeSse(makeChunk(completionId, created, model, delta, null));
						} else if (event.type === "tool_call") {
							sawToolCalls = true;
							const name = aliased && event.call.name === "read" ? "read_file" : event.call.name;
							const tc = {
								index: toolCallIndex++,
								id: event.call.id || `call_${randomUUID().slice(0, 12)}`,
								type: "function",
								function: { name, arguments: event.call.arguments },
							};
							const delta = roleSent ? { tool_calls: [tc] } : { role: "assistant", tool_calls: [tc] };
							roleSent = true;
							writeSse(makeChunk(completionId, created, model, delta, null));
						} else if (event.type === "done") {
							finished = true;
							const finishReason = event.finishReason ?? (sawToolCalls ? "tool_calls" : "stop");
							writeSse(makeChunk(completionId, created, model, {}, finishReason));
							if (event.usage !== undefined) {
								writeSse({
									id: completionId,
									object: "chat.completion.chunk",
									created,
									model,
									choices: [],
									usage: event.usage,
								});
							}
						}
					};

					try {
						if (!first.done) {
							emitEvent(first.value);
							for (;;) {
								const next = await iter.next();
								if (next.done || controller.signal.aborted || res.writableEnded) break;
								emitEvent(next.value);
							}
						}
						if (!finished && !res.writableEnded) {
							writeSse(
								makeChunk(
									completionId,
									created,
									model,
									roleSent ? {} : { role: "assistant", content: "" },
									sawToolCalls ? "tool_calls" : "stop",
								),
							);
						}
						if (!res.writableEnded) {
							res.write("data: [DONE]\n\n");
							res.end();
						}
					} catch (streamErr) {
						if (!controller.signal.aborted && !res.writableEnded) {
							const { body: errBody } = openAiErrorPayload(streamErr);
							writeSse(errBody);
							res.write("data: [DONE]\n\n");
							res.end();
						}
					} finally {
						if (typeof iter.return === "function") await iter.return().catch(() => {});
					}
					return;
				}

				const result = await conversation.chat(chatRequest);
				if (controller.signal.aborted || res.writableEnded) return;

				const toolCalls = result.toolCalls.map((call) => ({
					id: call.id || `call_${randomUUID().slice(0, 12)}`,
					type: "function",
					function: {
						name: aliased && call.name === "read" ? "read_file" : call.name,
						arguments: call.arguments,
					},
				}));
				const message = {
					role: "assistant",
					content: result.text || (toolCalls.length > 0 ? null : ""),
					...(result.reasoning ? { reasoning_content: result.reasoning } : {}),
					...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
				};
				const finishReason = result.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop");

				sendJson(res, 200, {
					id: completionId,
					object: "chat.completion",
					created,
					model,
					choices: [{ index: 0, message, finish_reason: finishReason }],
					usage: result.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
				});
			} catch (err) {
				if (controller.signal.aborted || res.writableEnded) return;
				const { status, body: errBody } = openAiErrorPayload(err);
				sendJson(res, status, errBody);
			} finally {
				res.off("close", onClientClose);
			}
			return;
		}

		sendJson(res, 405, {
			error: {
				message: `Method ${method} not allowed for ${pathname}`,
				type: "invalid_request_error",
				code: "method_not_allowed",
			},
		});
	});

	server.requestTimeout = Math.max(timeoutMs + 15_000, 135_000);
	server.headersTimeout = 60_000;
	server.keepAliveTimeout = 65_000;

	return { server, catalog, client, proxyApiKey, baseUrl, clientVersion, aliasReadFile };
}

function listenWithDualStackFallback(server, port, host) {
	return new Promise((resolvePromise, rejectPromise) => {
		const onError = (err) => {
			if (host === "::" && (err?.code === "EAFNOSUPPORT" || err?.code === "EADDRNOTAVAIL")) {
				server.removeListener("error", onError);
				server.listen({ port, host: "0.0.0.0" }, () => resolvePromise("0.0.0.0"));
				return;
			}
			rejectPromise(err);
		};
		server.once("error", onError);
		const opts = host === "::" ? { port, host, ipv6Only: false } : { port, host };
		server.listen(opts, () => {
			server.removeListener("error", onError);
			resolvePromise(host);
		});
	});
}

// Start only when executed directly (allows unit tests to import `createProxyServer`).
const isDirectRun =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
	const port = parsePositiveInt(process.env.PORT, DEFAULT_PORT) || DEFAULT_PORT;
	const host = (process.env.HOST ?? "::").trim() || "::";
	const instance = createProxyServer();

	const boundHost = await listenWithDualStackFallback(instance.server, port, host);
	// Warm the live catalog in the background without blocking startup/healthcheck.
	instance.catalog.refresh(true).catch(() => {});

	const modeLabel = instance.client.authenticated ? "authenticated (OPENCODE_API_KEY)" : "keyless (free-tier)";
	console.log(
		`[opencode-free-proxy] listening on [${boundHost}]:${port} | mode=${modeLabel} | ua=${getOpenCodeClientVersion(instance.clientVersion)} | upstream=${instance.baseUrl} | auth=${instance.proxyApiKey ? "enabled" : "DISABLED (warning)"} | read_file_alias=${instance.aliasReadFile}`,
	);
	if (!instance.proxyApiKey) {
		console.warn(
			"[opencode-free-proxy] WARNING: PROXY_API_KEY is not set. Set PROXY_API_KEY in Railway variables before exposing publicly.",
		);
	}

	const shutdown = (signal) => {
		console.log(`[opencode-free-proxy] received ${signal}, shutting down...`);
		instance.server.close(() => process.exit(0));
		setTimeout(() => process.exit(1), 10_000).unref();
	};
	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
}
