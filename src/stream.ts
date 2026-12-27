/**
 * Minimal OpenAI-compatible SSE chunk reader + delta accumulator.
 *
 * Handles cross-chunk line splits, ignores `event:`/comment lines, surfaces
 * `usage`, accepts both `reasoning_content` and `reasoning`, and flushes
 * accumulated tool calls on any non-null `finish_reason`, `[DONE]`, or `end()`
 * so models that finish tool calls with `finish_reason: "stop"` never drop them.
 */

export interface SseChunkHandler {
	onText?: (delta: string) => void;
	onReasoning?: (delta: string) => void;
	onToolCall?: (call: { id: string; name: string; arguments: string }) => void;
	onFinishReason?: (finishReason: string | null) => void;
	onUsage?: (usage: Record<string, unknown>) => void;
	onError?: (error: unknown) => void;
}

interface ToolCallBuffer {
	id: string;
	name: string;
	arguments: string;
	emitted: boolean;
}

export class SseParser {
	#buffer = "";
	#toolCalls = new Map<number | string, ToolCallBuffer>();

	constructor(private readonly handlers: SseChunkHandler) {}

	feed(text: string): void {
		this.#buffer += text;
		let sep: number;
		while ((sep = this.#buffer.indexOf("\n")) !== -1) {
			const line = this.#buffer.slice(0, sep).replace(/\r$/, "");
			this.#buffer = this.#buffer.slice(sep + 1);
			this.#handleLine(line);
		}
	}

	end(): void {
		if (this.#buffer.trim()) this.#handleLine(this.#buffer.replace(/\r$/, ""));
		this.#buffer = "";
		this.#flushToolCalls();
	}

	#handleLine(line: string): void {
		if (!line.startsWith("data:")) return;
		const payload = line.slice(5).trim();
		if (!payload) return;
		if (payload === "[DONE]") {
			this.#flushToolCalls();
			return;
		}
		let parsed: any;
		try {
			parsed = JSON.parse(payload);
		} catch {
			return;
		}
		if (parsed.error !== undefined) {
			this.handlers.onError?.(parsed.error);
			return;
		}
		const usage = parsed.usage;
		if (usage && typeof usage === "object") {
			this.handlers.onUsage?.(usage);
		}
		const choice = parsed.choices?.[0];
		if (!choice) return;
		const finishReason: string | null = choice.finish_reason ?? null;
		const delta = choice.delta ?? {};
		if (typeof finishReason === "string" && finishReason) this.handlers.onFinishReason?.(finishReason);
		if (Array.isArray(delta.tool_calls)) {
			for (const tc of delta.tool_calls as any[]) this.#accumulateToolCall(tc);
		}
		if (typeof delta.content === "string" && delta.content) this.handlers.onText?.(delta.content);
		const reasoningDelta =
			typeof delta.reasoning_content === "string" && delta.reasoning_content
				? delta.reasoning_content
				: typeof delta.reasoning === "string" && delta.reasoning
					? delta.reasoning
					: "";
		if (reasoningDelta) {
			this.handlers.onReasoning?.(reasoningDelta);
		}
		if (typeof finishReason === "string" && finishReason) {
			this.#flushToolCalls();
		}
	}

	#accumulateToolCall(tc: any): void {
		const streamIndex = typeof tc.index === "number" ? tc.index : undefined;
		const key: number | string = streamIndex !== undefined ? streamIndex : (tc.id ?? "");
		let buf = key === "" && this.#toolCalls.size > 0 ? undefined : this.#toolCalls.get(key);
		if (!buf && tc.id) buf = this.#toolCalls.get(tc.id);
		if (!buf) {
			buf = { id: tc.id ?? "", name: "", arguments: "", emitted: false };
			this.#toolCalls.set(key, buf);
			if (tc.id && key !== tc.id) {
				this.#toolCalls.set(tc.id, buf);
			}
		}
		if (!buf.id && tc.id) buf.id = tc.id;
		if (!buf.name && tc.function?.name) buf.name = tc.function.name;
		if (typeof tc.function?.arguments === "string") buf.arguments += tc.function.arguments;
	}

	#flushToolCalls(): void {
		for (const buf of this.#toolCalls.values()) {
			if (buf.emitted) continue;
			buf.emitted = true;
			this.handlers.onToolCall?.({ id: buf.id, name: buf.name, arguments: buf.arguments });
		}
	}
}
