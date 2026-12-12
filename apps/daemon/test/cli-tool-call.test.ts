// #1011: one MCP `tools/call` as one HTTP request — the wire callToolOverHttp
// reads (JSON or SSE answers, JSON-RPC errors, timeouts, and a mutation lost
// in flight). #1407: the cases that drove it through the local daemon's
// scoped session (connectCliToolClient, the loopback fetch, the shim's fake
// daemon harness) went with the local CLI.
import { describe, expect, it } from "vitest";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { UncertainToolCallError } from "@draftmesh/mcp/session-errors";
import { callToolOverHttp, ToolCallHttpError, ToolCallRpcError } from "../src/cli/tool-call.js";

/** A fetch that answers with `body` split into the given chunks. */
function answering(contentType: string, chunks: string[], status = 200): FetchLike {
  return async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      }),
      { status, headers: { "content-type": contentType } }
    );
}

const call = (fetch: FetchLike, timeoutMs?: number, name = "read_doc") =>
  callToolOverHttp({
    fetch,
    url: new URL("http://127.0.0.1:1/v1/mcp"),
    headers: {},
    name,
    args: {},
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

const failing = (code: string): FetchLike => () =>
  Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) }));

const RESULT = { content: [{ type: "text", text: "hello" }] };
const response = (id: number, payload: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, ...payload });

describe("callToolOverHttp's wire (#1011)", () => {
  it("reads a JSON answer, single or batched", async () => {
    expect(await call(answering("application/json", [response(1, { result: RESULT })]))).toEqual(RESULT);
    expect(
      await call(answering("application/json", [`[${response(7, { result: {} })},${response(1, { result: RESULT })}]`]))
    ).toEqual(RESULT);
  });

  it("finds the response in an SSE stream past notifications and other ids, across chunk boundaries", async () => {
    const stream = [
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`,
      `id: 2\nevent: message\ndata: ${response(9, { result: { content: [] } })}\n\n`,
      `: a comment\nevent: message\nda`,
      `ta: ${response(1, { result: RESULT })}\r`,
      `\n\r\n`,
    ];
    expect(await call(answering("text/event-stream", stream))).toEqual(RESULT);
  });

  it("splits a CRLF across chunks without ending the event early", async () => {
    const payload = response(1, { result: RESULT });
    // Split between two JSON tokens, so the two data lines rejoin as valid JSON.
    const half = payload.indexOf(",") + 1;
    const stream = [`data: ${payload.slice(0, half)}`, `\r`, `\ndata: `, `${payload.slice(half)}\r\n\r\n`];
    // Two data lines join with "\n" per SSE; JSON tolerates it between tokens.
    expect(await call(answering("text/event-stream", stream))).toEqual(RESULT);
  });

  it("takes a final event the server ended without a blank line", async () => {
    expect(await call(answering("text/event-stream", [`data: ${response(1, { result: RESULT })}`]))).toEqual(RESULT);
  });

  it("defaults a missing content array as the SDK's schema did", async () => {
    expect(await call(answering("application/json", [response(1, { result: { isError: true } })]))).toEqual({
      isError: true,
      content: [],
    });
  });

  it("throws a JSON-RPC error as `MCP error <code>: <message>`", async () => {
    const failure = await call(
      answering("text/event-stream", [`data: ${response(1, { error: { code: -32602, message: "Unknown tool: x" } })}\n\n`])
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ToolCallRpcError);
    expect((failure as Error).message).toBe("MCP error -32602: Unknown tool: x");
  });

  it("fails, rather than waits, when the stream ends without an answer", async () => {
    await expect(call(answering("text/event-stream", [`data: ${response(4, { result: {} })}\n\n`]))).rejects.toThrow(
      "Streamable HTTP error: The MCP response stream ended without an answer."
    );
  });

  it("words an HTTP refusal as the SDK's transport error", async () => {
    const failure = await call(answering("application/json", ['{"code":"unauthorized"}'], 401)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ToolCallHttpError);
    expect((failure as Error).message).toBe(
      'Streamable HTTP error: Error POSTing to endpoint: {"code":"unauthorized"}'
    );
    expect((failure as ToolCallHttpError).status).toBe(401);
  });

  it("refuses an unexpected content type", async () => {
    await expect(call(answering("text/html", ["<p>hi</p>"]))).rejects.toThrow(
      "Streamable HTTP error: Unexpected content type: text/html"
    );
  });

  it("reads a multi-megabyte answer in linear time, however finely it is chunked", async () => {
    const text = "x".repeat(8 * 1024 * 1024);
    const payload = `data: ${response(1, { result: { content: [{ type: "text", text }] } })}\n\n`;
    const chunks: string[] = [];
    for (let at = 0; at < payload.length; at += 8 * 1024) chunks.push(payload.slice(at, at + 8 * 1024));
    const started = performance.now();
    const result = await call(answering("text/event-stream", chunks));
    // Re-scanning the buffer per chunk took seconds at this size (#1011 review).
    expect(performance.now() - started).toBeLessThan(2_000);
    expect((result.content[0] as { text: string }).text.length).toBe(text.length);
  });

  it("says a mutation lost in flight may have landed, and a refused connect that nothing was sent", async () => {
    await expect(call(failing("ECONNRESET"), undefined, "save_doc")).rejects.toBeInstanceOf(UncertainToolCallError);
    await expect(call(failing("ECONNREFUSED"), undefined, "save_doc")).rejects.toThrow(
      "Streamable HTTP error: The request to DraftMesh failed: fetch failed"
    );
    // A read is safe to try again, so it is a plain failure either way.
    await expect(call(failing("ECONNRESET"), undefined, "read_doc")).rejects.toThrow(
      "Streamable HTTP error: The request to DraftMesh failed: fetch failed"
    );
  });

  it("times out as the SDK's request timeout did", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const failure = await call(hanging, 20).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ToolCallRpcError);
    expect((failure as Error).message).toBe("MCP error -32001: Request timed out");
  });
});
