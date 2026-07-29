// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import { createAiRunHandlers } from "./handlers";

describe("AI run handlers", () => {
  it("requires authentication", async () => {
    const context = createContext();
    context.authStore.getUserBySessionToken.mockResolvedValue(null);

    const response = await context.handlers.DELETE(request(), "run-1");

    expect(response.status).toBe(401);
    expect(context.runStore.getOwnedRun).not.toHaveBeenCalled();
  });

  it("returns the same 404 for missing and another user's run", async () => {
    const context = createContext();
    context.runStore.getOwnedRun.mockResolvedValue(null);

    const response = await context.handlers.DELETE(request(), "run-private");

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ code: "resource_not_found" });
    expect(context.cancellationRegistry.cancel).not.toHaveBeenCalled();
  });

  it("cancels an active owned run idempotently", async () => {
    const context = createContext();
    context.runStore.getOwnedRun.mockResolvedValue(run("running"));
    context.cancellationRegistry.cancel.mockReturnValue(true);

    const first = await context.handlers.DELETE(request(), "run-1");
    const second = await context.handlers.DELETE(request(), "run-1");

    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({ runId: "run-1", status: "cancelled" });
    await expect(second.json()).resolves.toEqual({ runId: "run-1", status: "cancelled" });
    expect(context.cancellationRegistry.cancel).toHaveBeenCalledTimes(2);
    expect(context.quotaStore.settle).toHaveBeenCalledTimes(2);
  });

  it("persists cancellation when the run is not active in this process", async () => {
    const context = createContext();
    context.runStore.getOwnedRun.mockResolvedValue(run("reserved"));
    context.cancellationRegistry.cancel.mockReturnValue(false);

    const response = await context.handlers.DELETE(request(), "run-1");

    await expect(response.json()).resolves.toEqual({
      runId: "run-1",
      status: "cancelled",
    });
    expect(context.quotaStore.settle).toHaveBeenCalledWith({
      inputTokens: 0,
      outputTokens: 0,
      runId: "run-1",
      status: "cancelled",
    });
  });

  it("returns the database terminal when completion wins the cancellation race", async () => {
    const context = createContext();
    context.runStore.getOwnedRun.mockResolvedValue(run("running"));
    context.cancellationRegistry.cancel.mockReturnValue(true);
    context.quotaStore.settle.mockResolvedValue(run("succeeded"));

    const response = await context.handlers.DELETE(request(), "run-1");

    await expect(response.json()).resolves.toEqual({
      runId: "run-1",
      status: "succeeded",
    });
  });

  it.each(["succeeded", "cancelled", "failed"] as const)(
    "returns an existing %s terminal without cancelling again",
    async (status) => {
      const context = createContext();
      context.runStore.getOwnedRun.mockResolvedValue(run(status));

      const response = await context.handlers.DELETE(request(), "run-1");

      await expect(response.json()).resolves.toEqual({ runId: "run-1", status });
      expect(context.cancellationRegistry.cancel).not.toHaveBeenCalled();
      expect(context.quotaStore.settle).not.toHaveBeenCalled();
    },
  );
});

function createContext() {
  const authStore = {
    getUserBySessionToken: vi.fn().mockResolvedValue({ id: "user-1" }),
  };
  const cancellationRegistry = { cancel: vi.fn() };
  const quotaStore = { settle: vi.fn().mockResolvedValue(run("cancelled")) };
  const runStore = { getOwnedRun: vi.fn() };
  return {
    authStore,
    cancellationRegistry,
    handlers: createAiRunHandlers({
      authStore,
      cancellationRegistry,
      quotaStore,
      runStore,
    }),
    quotaStore,
    runStore,
  };
}

function run(status: "reserved" | "running" | "succeeded" | "cancelled" | "failed") {
  return {
    errorCode: null,
    expiresAt: 2000,
    finishedAt: status === "reserved" || status === "running" ? null : 1500,
    id: "run-1",
    inputTokens: 0,
    modelId: "chat-test",
    operation: "rewrite" as const,
    outputTokens: 0,
    requestHash: "request-hash",
    reservedTokens: 10,
    sourceBlockId: null,
    sourceDocumentId: null,
    startedAt: 1000,
    status,
    userId: "user-1",
    workspaceId: "workspace-1",
  };
}

function request() {
  return new Request("http://localhost/api/ai/runs/run-1", {
    headers: { Cookie: "notion_editor_session=session-token" },
    method: "DELETE",
  });
}
