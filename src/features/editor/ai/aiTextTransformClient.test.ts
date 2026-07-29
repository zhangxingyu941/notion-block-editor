// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import { createAiTextTransformClient } from "./aiTextTransformClient";

describe("AI text transform client", () => {
  afterEach(() => vi.restoreAllMocks());

  it("posts a fresh idempotency key and decodes ordered SSE frames across chunks", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      "event: run\ndata: {\"operation\":\"rewrite\",\"runId\":\"run-1\"}\n\n",
      "event: delta\ndata: {\"text\":\"Draft\"}\n\n"
        + "event: result\ndata: {\"text\":\"Final\"}\n\n",
      "event: usage\ndata: {\"usage\":{\"inputTokens\":1,\"outputTokens\":2}}\n\n"
        + "event: done\ndata: {}\n\n",
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const client = createAiTextTransformClient({ createIdempotencyKey: () => "attempt-1" });

    await expect(collect(client.transform(request()))).resolves.toEqual([
      { operation: "rewrite", runId: "run-1", type: "run" },
      { text: "Draft", type: "delta" },
      { text: "Final", type: "result" },
      { type: "usage", usage: { inputTokens: 1, outputTokens: 2 } },
      { type: "done" },
    ]);
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces/workspace-1/ai/transform", {
      body: JSON.stringify({
        blockId: "block-1",
        documentId: "document-1",
        documentRevision: 3,
        operation: "rewrite",
        selection: {
          endCodePoint: 5,
          startCodePoint: 0,
          textHash: "f27fede2220bcd326aee3a7e35c735a7132771d27134b9e91cc7b22a3f22c359",
        },
      }),
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        "Idempotency-Key": "attempt-1",
      },
      method: "POST",
      signal: undefined,
    });
  });

  it("preserves a stable pre-stream JSON error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      code: "source_changed",
      error: "Source changed",
      retryable: false,
    }), { headers: { "Content-Type": "application/json" }, status: 409 })));
    const client = createAiTextTransformClient({ createIdempotencyKey: () => "attempt-1" });

    await expect(collect(client.transform(request()))).rejects.toMatchObject({
      code: "source_changed",
      status: 409,
    });
  });

  it("rejects a malformed terminal sequence instead of silently accepting it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sseResponse([
      "event: run\ndata: {\"operation\":\"rewrite\",\"runId\":\"run-1\"}\n\n",
      "event: done\ndata: {}\n\n",
    ])));
    const client = createAiTextTransformClient({ createIdempotencyKey: () => "attempt-1" });

    await expect(collect(client.transform(request()))).rejects.toMatchObject({
      code: "invalid_model_output",
    });
  });

  it("cancels a known run through the existing cancellation endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      runId: "run-1",
      status: "cancelled",
    }), { headers: { "Content-Type": "application/json" }, status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createAiTextTransformClient();

    await expect(client.cancel("run-1")).resolves.toEqual({ runId: "run-1", status: "cancelled" });
    expect(fetchMock).toHaveBeenCalledWith("/api/ai/runs/run-1", {
      headers: { Accept: "application/json" },
      method: "DELETE",
    });
  });
});

function request() {
  return {
    blockId: "block-1",
    documentId: "document-1",
    documentRevision: 3,
    operation: "rewrite" as const,
    selection: {
      endCodePoint: 5,
      startCodePoint: 0,
      textHash: "f27fede2220bcd326aee3a7e35c735a7132771d27134b9e91cc7b22a3f22c359",
    },
    workspaceId: "workspace-1",
  };
}

function sseResponse(chunks: string[]) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), {
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

async function collect<T>(events: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const event of events) result.push(event);
  return result;
}
