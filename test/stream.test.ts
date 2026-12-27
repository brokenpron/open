import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SseParser } from "../src/stream.js";

interface Log {
	text: string[];
	reasoning: string[];
	toolCalls: { id: string; name: string; arguments: string }[];
	finishReasons: (string | null)[];
	usages: Record<string, unknown>[];
	errors: unknown[];
}

function makeParser() {
	const log: Log = { text: [], reasoning: [], toolCalls: [], finishReasons: [], usages: [], errors: [] };
	const parser = new SseParser({
		onText: (delta) => log.text.push(delta),
		onReasoning: (delta) => log.reasoning.push(delta),
		onToolCall: (call) => log.toolCalls.push(call),
		onFinishReason: (reason) => log.finishReasons.push(reason),
		onUsage: (usage) => log.usages.push(usage),
		onError: (error) => log.errors.push(error),
	});
	return { parser, log };
}

describe("SSE parser", () => {
	it("parses text deltas across split chunks", () => {
		const { parser, log } = makeParser();
		const dataLine = 'data: {"choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}\n\n';
		parser.feed(dataLine.slice(0, 25));
		parser.feed(dataLine.slice(25));
		assert.deepStrictEqual(log.text, ["Hello"]);
	});

	it("handles both reasoning_content and reasoning deltas", () => {
		const { parser, log } = makeParser();
		parser.feed('data: {"choices":[{"index":0,"delta":{"reasoning_content":"a"},"finish_reason":null}]}\n\n');
		parser.feed('data: {"choices":[{"index":0,"delta":{"reasoning":"b"},"finish_reason":null}]}\n\n');
		assert.deepStrictEqual(log.reasoning, ["a", "b"]);
	});

	it("flushes tool calls on tool_calls, stop, or [DONE] without duplicates", () => {
		const a = makeParser();
		a.parser.feed(
			'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{\\"path\\":\\"x\\"}"}}]},"finish_reason":"stop"}]}\n\n',
		);
		a.parser.feed("data: [DONE]\n\n");
		assert.strictEqual(a.log.toolCalls.length, 1);
		assert.strictEqual(a.log.toolCalls[0]!.arguments, '{"path":"x"}');

		const b = makeParser();
		b.parser.feed(
			'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c2","function":{"name":"read","arguments":"{}"}}]},"finish_reason":null}]}\n\n',
		);
		assert.strictEqual(b.log.toolCalls.length, 0);
		b.parser.feed("data: [DONE]\n\n");
		assert.strictEqual(b.log.toolCalls.length, 1);
	});

	it("surfaces in-stream errors and ignores broken JSON", () => {
		const { parser, log } = makeParser();
		parser.feed("data: {broken json...\n\n");
		parser.feed('data: {"error":{"type":"server_error","message":"boom"}}\n\n');
		assert.strictEqual(log.errors.length, 1);
	});

	it("flushes a trailing buffered line on end()", () => {
		const { parser, log } = makeParser();
		parser.feed('data: {"choices":[{"index":0,"delta":{"content":"tail"},"finish_reason":null}]}');
		parser.end();
		assert.deepStrictEqual(log.text, ["tail"]);
	});
});
