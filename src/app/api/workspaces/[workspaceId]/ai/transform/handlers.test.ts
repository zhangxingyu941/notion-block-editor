// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import { AiDomainError } from "@/server/ai/aiErrors";
import { createAiTextTransformHandlers } from "./handlers";

describe("workspace AI text transform handlers", () => {
  it("requires an authenticated session before parsing or preparing a transform", async () => {
    const context = createContext();
    context.authStore.getUserBySessionToken.mockResolvedValue(null);

    const response = await context.handlers.POST(request(), "workspace-1");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ code: "authentication_required" });
    expect(context.service.prepare).not.toHaveBeenCalled();
  });

  it("returns a stable JSON error when source verification fails before streaming", async () => {
    const context = createContext();
    context.service.prepare.mockRejectedValueOnce(new AiDomainError("source_changed"));

    const response = await context.handlers.POST(request(), "workspace-1");

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "source_changed" });
    expect(context.service.stream).not.toHaveBeenCalled();
  });

  it("forwards the idempotency header and streams ordered SSE events", async () => {
    const context = createContext();

    const response = await context.handlers.POST(request({ "Idempotency-Key": "attempt-42" }), "workspace-1");

    expect(response.headers.get("Content-Type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store, no-transform");
    expect(context.service.prepare).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: "attempt-42",
      operation: "rewrite",
    }), { id: "user-1" }, "workspace-1");
    await expect(response.text()).resolves.toBe(
      "event: run\ndata: {\"operation\":\"rewrite\",\"runId\":\"run-1\"}\n\n"
      + "event: result\ndata: {\"text\":\"Rewritten text\"}\n\n"
      + "event: usage\ndata: {\"usage\":{\"inputTokens\":1,\"outputTokens\":2}}\n\n"
      + "event: done\ndata: {}\n\n",
    );
  });

  it("rejects a missing idempotency key before preparing a transform", async () => {
    const context = createContext();

    const response = await context.handlers.POST(request({}), "workspace-1");

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ code: "invalid_model_output" });
    expect(context.service.prepare).not.toHaveBeenCalled();
  });
});

function createContext() {
  const authStore = { getUserBySessionToken: vi.fn().mockResolvedValue({ id: "user-1" }) };
  const service = {
    prepare: vi.fn().mockResolvedValue({ prepared: true }),
    stream: vi.fn(async function* () {
      yield { operation: "rewrite" as const, runId: "run-1", type: "run" as const };
      yield { text: "Rewritten text", type: "result" as const };
      yield { type: "usage" as const, usage: { inputTokens: 1, outputTokens: 2 } };
      yield { type: "done" as const };
    }),
  };
  return {
    authStore,
    handlers: createAiTextTransformHandlers({ authStore, service }),
    service,
  };
}

function request(headers: Record<string, string> = { "Idempotency-Key": "attempt-1" }) {
  return new Request("http://localhost/api/workspaces/workspace-1/ai/transform", {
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
      Cookie: "notion_editor_session=session-token",
      "Content-Type": "application/json",
      ...headers,
    },
    method: "POST",
  });
}
