// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import { createAiWorkspaceQaClient } from "./aiWorkspaceQaClient";

describe("workspace AI Q&A client", () => {
  afterEach(() => vi.restoreAllMocks());

  it("posts a fresh idempotency key and decodes the grounded answer stream", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      "event: run\ndata: {\"operation\":\"ask\",\"runId\":\"run-1\"}\n\n",
      "event: sources\ndata: {\"sources\":[{\"blockId\":\"block-1\",\"documentId\":\"document-1\",\"documentTitle\":\"Project plan\",\"endCodePoint\":12,\"id\":\"source-1\",\"startCodePoint\":0,\"summary\":\"Ship on Friday\"}]}\n\n",
      "event: delta\ndata: {\"text\":\"The release is Friday.\"}\n\n",
      "event: usage\ndata: {\"usage\":{\"inputTokens\":3,\"outputTokens\":5}}\n\n",
      "event: done\ndata: {}\n\n",
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const client = createAiWorkspaceQaClient({ createIdempotencyKey: () => "attempt-1" });

    await expect(collect(client.ask({ question: "When is the release?", workspaceId: "workspace-1" }))).resolves.toEqual([
      { operation: "ask", runId: "run-1", type: "run" },
      {
        sources: [{
          blockId: "block-1",
          documentId: "document-1",
          documentTitle: "Project plan",
          endCodePoint: 12,
          id: "source-1",
          startCodePoint: 0,
          summary: "Ship on Friday",
        }],
        type: "sources",
      },
      { text: "The release is Friday.", type: "delta" },
      { type: "usage", usage: { inputTokens: 3, outputTokens: 5 } },
      { type: "done" },
    ]);
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces/workspace-1/ai/ask", {
      body: JSON.stringify({ question: "When is the release?" }),
      headers: {
        Accept: "text/event-stream, application/json",
        "Content-Type": "application/json",
        "Idempotency-Key": "attempt-1",
      },
      method: "POST",
      signal: undefined,
    });
  });

  it("emits a terminal indexing disposition without expecting an SSE stream", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ disposition: "indexing" }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    })));
    const client = createAiWorkspaceQaClient();

    await expect(collect(client.ask({ question: "Status?", workspaceId: "workspace-1" }))).resolves.toEqual([
      { disposition: "indexing", type: "disposition" },
    ]);
  });

  it("rejects an answer stream that omits trusted sources", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sseResponse([
      "event: run\ndata: {\"operation\":\"ask\",\"runId\":\"run-1\"}\n\n",
      "event: delta\ndata: {\"text\":\"Unsupported\"}\n\n",
    ])));
    const client = createAiWorkspaceQaClient();

    await expect(collect(client.ask({ question: "Status?", workspaceId: "workspace-1" }))).rejects.toMatchObject({
      code: "invalid_model_output",
    });
  });
});

function sseResponse(chunks: string[]) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

async function collect<T>(events: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const event of events) result.push(event);
  return result;
}
