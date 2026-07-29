import { describe, expect, it, vi } from "vitest";
import type { EnabledAiConfig } from "./aiConfig";
import { AiDomainError } from "./aiErrors";
import { AiOrchestrator, type AiStreamEvent } from "./aiOrchestrator";
import { AiRunCancellationRegistry } from "./aiRunCancellationRegistry";
import type { AiProvider } from "./aiTypes";

const config: EnabledAiConfig = {
  apiKey: "not-visible-to-orchestrator-output",
  baseUrl: "http://fake-ai:4010/v1",
  chatModel: "chat-test",
  embeddingModel: "embedding-test",
  enabled: true,
  limits: {
    dailyTokensPerUser: 100,
    dailyTokensPerWorkspace: 1000,
    maxConcurrentStreamsPerUser: 2,
    maxInputChars: 1000,
    maxOutputTokens: 128,
    requestsPerMinutePerUser: 10,
  },
  redisUrl: "redis://redis:6379",
  requestTimeoutMs: 1000,
};

describe("AiOrchestrator", () => {
  it("streams run, delta, usage and one done terminal in order", async () => {
    const context = createContext();

    const events = await collect(context.orchestrator.streamText(
      request(),
      new AbortController().signal,
    ));

    expect(events).toEqual([
      { operation: "rewrite", runId: "run-generated", type: "run" },
      { text: "确定", type: "delta" },
      { text: "性结果", type: "delta" },
      { type: "usage", usage: { inputTokens: 7, outputTokens: 3 } },
      { type: "done" },
    ] satisfies AiStreamEvent[]);
    expect(context.quota.reserve.mock.invocationCallOrder[0]).toBeLessThan(
      context.runStore.markRunning.mock.invocationCallOrder[0],
    );
    expect(context.runStore.markRunning).toHaveBeenCalledWith(
      "run-generated",
      62_000,
    );
    expect(context.runStore.markRunning.mock.invocationCallOrder[0]).toBeLessThan(
      context.admission.refresh.mock.invocationCallOrder[0],
    );
    expect(context.admission.refresh.mock.invocationCallOrder[0]).toBeLessThan(
      context.provider.streamText.mock.invocationCallOrder[0],
    );
    expect(context.quota.settle).toHaveBeenCalledWith(expect.objectContaining({
      inputTokens: 7,
      outputTokens: 3,
      status: "succeeded",
    }));
    expect(context.admission.active).toBe(0);
    expect(context.metrics.activeStreams.inc).toHaveBeenCalledOnce();
    expect(context.metrics.activeStreams.dec).toHaveBeenCalledOnce();
    expect(context.metrics.firstToken).toHaveBeenCalledWith("rewrite", 0);
    expect(context.metrics.request).toHaveBeenCalledWith("rewrite", "success", 0);
    expect(context.metrics.tokens).toHaveBeenCalledWith("rewrite", "input", 7);
    expect(context.metrics.tokens).toHaveBeenCalledWith("rewrite", "output", 3);
  });

  it("never calls the provider when quota reservation fails", async () => {
    const context = createContext();
    context.quota.reserve.mockRejectedValueOnce(new AiDomainError("quota_exhausted"));

    await expect(collect(context.orchestrator.streamText(
      request(),
      new AbortController().signal,
    ))).rejects.toMatchObject({ code: "quota_exhausted" });

    expect(context.provider.streamText).not.toHaveBeenCalled();
    expect(context.quota.settle).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "quota_exhausted",
      status: "failed",
    }));
    expect(context.admission.active).toBe(0);
  });

  it("does not call the provider when cancellation settles before registration", async () => {
    const context = createContext({ markRunningStatus: "cancelled" });

    await expect(collect(context.orchestrator.streamText(
      request(),
      new AbortController().signal,
    ))).resolves.toEqual([
      { operation: "rewrite", runId: "run-generated", type: "run" },
      { code: "provider_unavailable", retryable: true, type: "error" },
    ]);

    expect(context.provider.streamText).not.toHaveBeenCalled();
    expect(context.quota.settle).not.toHaveBeenCalled();
    expect(context.admission.active).toBe(0);
  });

  it("honors a process-local cancellation requested before registration", async () => {
    const context = createContext({ settledStatus: "cancelled" });
    expect(context.cancellationRegistry.cancel("run-generated")).toBe(false);

    await expect(collect(context.orchestrator.streamText(
      request(),
      new AbortController().signal,
    ))).resolves.toEqual([
      { operation: "rewrite", runId: "run-generated", type: "run" },
      { code: "provider_unavailable", retryable: true, type: "error" },
    ]);

    expect(context.provider.streamText).not.toHaveBeenCalled();
    expect(context.metrics.request).toHaveBeenCalledWith("rewrite", "cancelled", 0);
  });

  it("does not report success when persistent cancellation wins final settlement", async () => {
    const context = createContext({ settledStatus: "cancelled" });

    await expect(collect(context.orchestrator.streamText(
      request(),
      new AbortController().signal,
    ))).resolves.toEqual([
      { operation: "rewrite", runId: "run-generated", type: "run" },
      { text: "确定", type: "delta" },
      { text: "性结果", type: "delta" },
      { code: "provider_unavailable", retryable: true, type: "error" },
    ]);

    expect(context.metrics.request).toHaveBeenCalledWith("rewrite", "cancelled", 0);
    expect(context.metrics.request).not.toHaveBeenCalledWith("rewrite", "success", 0);
  });

  it("settles estimated consumed tokens and releases the lease after cancellation", async () => {
    const context = createContext({ cancelledProvider: true });
    const controller = new AbortController();
    controller.abort(new DOMException("request closed", "AbortError"));

    const events = await collect(context.orchestrator.streamText(
      request(),
      controller.signal,
    ));

    expect(events.at(-1)).toEqual({
      code: "provider_unavailable",
      retryable: true,
      type: "error",
    });
    expect(context.quota.settle).toHaveBeenCalledWith(expect.objectContaining({
      status: "cancelled",
    }));
    expect(context.admission.active).toBe(0);
  });

  it("does not call admission or provider for a completed idempotent replay", async () => {
    const context = createContext({ replayed: true });

    await expect(collect(context.orchestrator.streamText(
      request(),
      new AbortController().signal,
    ))).resolves.toEqual([
      { operation: "rewrite", runId: "run-existing", type: "run" },
      { type: "done" },
    ]);
    expect(context.admission.acquire).not.toHaveBeenCalled();
    expect(context.provider.streamText).not.toHaveBeenCalled();
  });

  it("records the original terminal outcome for an idempotent replay", async () => {
    const context = createContext({ replayedStatus: "cancelled" });

    await expect(collect(context.orchestrator.streamText(
      request(),
      new AbortController().signal,
    ))).resolves.toEqual([
      { operation: "rewrite", runId: "run-existing", type: "run" },
      { code: "provider_unavailable", retryable: true, type: "error" },
    ]);

    expect(context.metrics.request).toHaveBeenCalledWith("rewrite", "cancelled", 0);
    expect(context.metrics.request).not.toHaveBeenCalledWith("rewrite", "success", 0);
  });

  it("rejects oversized input before creating a run", async () => {
    const context = createContext();

    await expect(collect(context.orchestrator.streamText({
      ...request(),
      user: "x".repeat(1001),
    }, new AbortController().signal))).rejects.toMatchObject({
      code: "input_too_large",
    });
    expect(context.runStore.createRun).not.toHaveBeenCalled();
  });

  it("runs embeddings through admission, quota settlement, and embedding model run metadata", async () => {
    const context = createContext();
    context.provider.embed.mockResolvedValue({
      usage: { inputTokens: 4, outputTokens: 0 },
      vectors: [[0.25, 0.75]],
    });

    await expect(context.orchestrator.embed({
      idempotencyKey: "index-key",
      operation: "index",
      requestHash: "index-hash",
      sourceDocumentId: "document-1",
      texts: ["发布窗口"],
      userId: "user-1",
      workspaceId: "workspace-1",
    }, new AbortController().signal)).resolves.toEqual({
      usage: { inputTokens: 4, outputTokens: 0 },
      vectors: [[0.25, 0.75]],
    });
    expect(context.runStore.createRun).toHaveBeenCalledWith(expect.objectContaining({
      modelId: "embedding-test",
      operation: "index",
    }));
    expect(context.provider.embed).toHaveBeenCalledWith(
      { texts: ["发布窗口"] },
      expect.any(AbortSignal),
    );
    expect(context.quota.settle).toHaveBeenCalledWith(expect.objectContaining({
      inputTokens: 4,
      outputTokens: 0,
      status: "succeeded",
    }));
  });
});

function createContext(options: {
  cancelledProvider?: boolean;
  markRunningStatus?: "running" | "cancelled";
  replayed?: boolean;
  replayedStatus?: "succeeded" | "cancelled" | "failed";
  settledStatus?: "succeeded" | "cancelled" | "failed";
} = {}) {
  const replayed = options.replayed === true || options.replayedStatus !== undefined;
  const replayedStatus = options.replayedStatus ?? "succeeded";
  const terminalRun = {
    errorCode: null,
    expiresAt: 2000,
    finishedAt: replayed ? 1500 : null,
    id: replayed ? "run-existing" : "run-generated",
    inputTokens: replayed ? 7 : 0,
    modelId: "chat-test",
    operation: "rewrite" as const,
    outputTokens: replayed ? 3 : 0,
    requestHash: "request-hash",
    reservedTokens: 0,
    sourceBlockId: null,
    sourceDocumentId: null,
    startedAt: 1000,
    status: replayed ? replayedStatus : "reserved" as const,
    userId: "user-1",
    workspaceId: "workspace-1",
  };
  const runStore = {
    createRun: vi.fn().mockResolvedValue({
      created: !replayed,
      run: terminalRun,
    }),
    getOwnedRun: vi.fn(),
    markRunning: vi.fn().mockResolvedValue({
      ...terminalRun,
      status: options.markRunningStatus ?? "running",
    }),
  };
  const quota = {
    releaseExpired: vi.fn(),
    remainingUserTokens: vi.fn(),
    reserve: vi.fn().mockResolvedValue(undefined),
    settle: vi.fn().mockResolvedValue({
      ...terminalRun,
      status: options.settledStatus ?? "succeeded",
    }),
    usage: vi.fn(),
  };
  const admission = {
    active: 0,
    refresh: vi.fn(),
    acquire: vi.fn(async () => {
      admission.active += 1;
      let released = false;
      return {
        refresh: admission.refresh,
        async release() {
          if (released) return;
          released = true;
          admission.active -= 1;
        },
      };
    }),
  };
  const provider = {
    embed: vi.fn(),
    generateObject: vi.fn(),
    streamText: vi.fn(async function* (_input, signal) {
      if (options.cancelledProvider && signal.aborted) throw signal.reason;
      yield { text: "确定" };
      yield { text: "性结果" };
      yield { text: "", usage: { inputTokens: 7, outputTokens: 3 } };
    }),
  } satisfies AiProvider;
  const metrics = {
    activeStreams: { dec: vi.fn(), inc: vi.fn() },
    firstToken: vi.fn(),
    request: vi.fn(),
    tokens: vi.fn(),
  };
  const cancellationRegistry = new AiRunCancellationRegistry();
  const orchestrator = new AiOrchestrator({
    admission,
    cancellationRegistry,
    config,
    createRunId: () => "run-generated",
    metrics,
    now: () => 1000,
    provider,
    quota,
    runStore,
  });
  return {
    admission,
    cancellationRegistry,
    metrics,
    orchestrator,
    provider,
    quota,
    runStore,
  };
}

function request() {
  return {
    idempotencyKey: "idempotency-key",
    maxOutputTokens: 128,
    operation: "rewrite" as const,
    requestHash: "request-hash",
    system: "System rule",
    user: "Source text",
    userId: "user-1",
    workspaceId: "workspace-1",
  };
}

async function collect<T>(iterable: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}
