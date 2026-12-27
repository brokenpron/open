/**
 * Standalone client for OpenCode Console models (keyless free-tier shape or
 * optional authenticated Console/Go API key). Zero runtime dependencies.
 */
import { OpenCodeFreeClient } from "./client.js";
import type { ClientOptions } from "./types.js";

export { OpenCodeFreeClient, Conversation } from "./client.js";
export {
	OpenCodeFreeError,
	classifyGatewayError,
	errorCodeToHttpStatus,
	isOpenCodeStaleCredentialError,
	isFreeOpenCodeModelId,
	DEFAULT_FREE_MODELS_WITHOUT_SUFFIX,
	type OpenCodeErrorCode,
} from "./errors.js";
export {
	getOpenCodeClientVersion,
	buildOpenCodeUserAgent,
	sanitizeOpenCodeClientSlug,
	OPENCODE_MIN_UA_VERSION,
} from "./identity.js";
export { getOpenCodeSessionId, mintOpenCodeSessionId, resetSessionIdCache } from "./session.js";
export {
	OpenCodeCatalog,
	parseOpenCodeCatalog,
	OPENCODE_CATALOG_URL,
	DEFAULT_CATALOG_TTL_MS,
	FALLBACK_FREE_MODELS,
	type CatalogModel,
	type CatalogOptions,
	type CatalogSource,
} from "./catalog.js";
export { SseParser, type SseChunkHandler } from "./stream.js";
export type {
	ChatContentPart,
	ChatMessage,
	ChatRequest,
	ChatResult,
	ClientOptions,
	StreamEvent,
	Tool,
	ToolCall,
} from "./types.js";

/** Convenience factory: `const opencode = createOpenCodeFree({ client: "youragent" }).` */
export function createOpenCodeFree(options?: ClientOptions): OpenCodeFreeClient {
	return new OpenCodeFreeClient(options);
}
