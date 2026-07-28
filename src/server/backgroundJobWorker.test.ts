import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundJob } from "./backgroundJobQueue";
import {
  BackgroundJobWorker,
  PermanentBackgroundJobError,
  parseBackgroundJobConcurrency,
  RetryableBackgroundJobError,
  type BackgroundJobWorkerOptions,
} from "./backgroundJobWorker";

describe("BackgroundJobWorker", () => {
  let handlers: Map<string, {
    execute: (job: BackgroundJob) => Promise<{ status: "cancelled" } | { status: "succeeded" }>;
    finalizeFailure?: BackgroundJobWorkerOptions["handlers"] extends ReadonlyMap<string, infer Handler>
      ? Handler extends { finalizeFailure?: infer Finalizer } ? Finalizer : never
      : never;
  }>;
  let logger: { error: ReturnType<typeof vi.fn> };
  let now: number;
  let queue: {
    cancel: ReturnType<typeof vi.fn>;
    claimNext: ReturnType<typeof vi.fn>;
    cleanup: ReturnType<typeof vi.fn>;
    complete: ReturnType<typeof vi.fn>;
    fail: ReturnType<typeof vi.fn>;
  };
  let sleep: ReturnType<typeof vi.fn>;
  let worker: BackgroundJobWorker;

  beforeEach(() => {
    now = 1_000;
    handlers = new Map();
    logger = { error: vi.fn() };
    queue = {
      cancel: vi.fn(),
      claimNext: vi.fn().mockResolvedValue(null),
      cleanup: vi.fn().mockResolvedValue(0),
      complete: vi.fn(),
      fail: vi.fn(),
    };
    sleep = vi.fn(async () => undefined);
    worker = createWorker();
  });

  it.each([
    [undefined, 4],
    ["1", 1],
    ["8", 8],
  ])("parses worker concurrency %s", (value, expected) => {
    expect(parseBackgroundJobConcurrency(value)).toBe(expected);
  });

  it.each(["0", "-1", "1.5", "abc"])(
    "rejects invalid worker concurrency %s",
    (value) => {
      expect(() => parseBackgroundJobConcurrency(value))
        .toThrow("BACKGROUND_JOB_CONCURRENCY");
    },
  );

  it("dispatches one claimed job and completes it", async () => {
    queue.claimNext.mockResolvedValueOnce({
      disposition: "execute",
      job: job({ type: "known" }),
    });
    const execute = vi.fn().mockResolvedValue({ status: "succeeded" as const });
    handlers.set("known", { execute });

    await worker.runOnce();

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ id: "job-1" }));
    expect(queue.complete).toHaveBeenCalledWith("job-1", worker.workerId);
  });

  it("retries retryable errors and finalizes permanent errors", async () => {
    queue.claimNext.mockResolvedValue({
      disposition: "execute",
      job: job({ type: "known" }),
    });
    const finalizeFailure = vi.fn();
    const handler = {
      execute: vi.fn()
        .mockRejectedValueOnce(new RetryableBackgroundJobError("smtp_delivery_failed"))
        .mockRejectedValueOnce(new PermanentBackgroundJobError("invalid_payload")),
      finalizeFailure,
    };
    handlers.set("known", handler);

    await worker.runOnce();
    expect(queue.fail).toHaveBeenLastCalledWith(
      "job-1",
      worker.workerId,
      expect.objectContaining({ code: "smtp_delivery_failed", retryable: true }),
      finalizeFailure,
    );

    await worker.runOnce();
    expect(queue.fail).toHaveBeenLastCalledWith(
      "job-1",
      worker.workerId,
      expect.objectContaining({ code: "invalid_payload", retryable: false }),
      finalizeFailure,
    );
  });

  it("marks a handler cancellation as cancelled", async () => {
    queue.claimNext.mockResolvedValueOnce({
      disposition: "execute",
      job: job({ type: "known" }),
    });
    handlers.set("known", {
      execute: vi.fn().mockResolvedValue({ status: "cancelled" }),
    });

    await worker.runOnce();

    expect(queue.cancel).toHaveBeenCalledWith("job-1", worker.workerId);
  });

  it("finalizes an expired fifth lease without executing the handler", async () => {
    const execute = vi.fn();
    const finalizeFailure = vi.fn();
    handlers.set("known", { execute, finalizeFailure });
    queue.claimNext.mockResolvedValueOnce({
      disposition: "finalize-expired-lease",
      job: job({ attempts: 5, type: "known" }),
    });

    await worker.runOnce();

    expect(execute).not.toHaveBeenCalled();
    expect(queue.fail).toHaveBeenCalledWith(
      "job-1",
      worker.workerId,
      expect.objectContaining({
        code: "job_lease_expired_after_final_attempt",
        retryable: false,
      }),
      finalizeFailure,
    );
  });

  it("fails an unknown type permanently without logging its payload", async () => {
    queue.claimNext.mockResolvedValueOnce({
      disposition: "execute",
      job: job({ payload: { token: "secret" }, type: "unknown" }),
    });

    await worker.runOnce();

    expect(queue.fail).toHaveBeenCalledWith(
      "job-1",
      worker.workerId,
      expect.objectContaining({
        code: "unknown_background_job_type",
        retryable: false,
      }),
      undefined,
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("secret");
  });

  it("waits for in-flight work when stopped", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const execute = vi.fn(async () => {
      await gate;
      return { status: "succeeded" as const };
    });
    handlers.set("known", { execute });
    queue.claimNext.mockResolvedValueOnce({
      disposition: "execute",
      job: job({ type: "known" }),
    });

    const running = worker.start();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const stopping = worker.stop();
    expect(queue.complete).not.toHaveBeenCalled();
    releaseGate();
    await stopping;
    await running;

    expect(queue.complete).toHaveBeenCalledOnce();
  });

  it("backs off repeated database claim failures", async () => {
    const blockingSleep = vi.fn(async (_milliseconds: number, signal: AbortSignal) => {
      if (blockingSleep.mock.calls.length < 2) return;
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    queue.claimNext
      .mockRejectedValueOnce(new Error("database down"))
      .mockRejectedValueOnce(new Error("database still down"));
    const retryingWorker = createWorker({ sleep: blockingSleep });

    const running = retryingWorker.start();
    await vi.waitFor(() => expect(blockingSleep).toHaveBeenCalledTimes(2));
    await retryingWorker.stop();
    await running;

    expect(blockingSleep.mock.calls.map(([milliseconds]) => milliseconds))
      .toEqual([1_000, 2_000]);
  });

  it("runs cleanup at startup and no more than once per hour", async () => {
    await worker.runOnce();
    await worker.runOnce();
    expect(queue.cleanup).toHaveBeenCalledTimes(1);
    now += 60 * 60_000;
    await worker.runOnce();
    expect(queue.cleanup).toHaveBeenCalledTimes(2);
  });

  it("reports only fixed job lifecycle outcomes", async () => {
    const observer = {
      claimFailed: vi.fn(),
      finished: vi.fn(),
      started: vi.fn(),
    };
    handlers.set("success", {
      execute: vi.fn().mockResolvedValue({ status: "succeeded" }),
    });
    handlers.set("cancel", {
      execute: vi.fn().mockResolvedValue({ status: "cancelled" }),
    });
    handlers.set("retry", {
      execute: vi.fn().mockRejectedValue(
        new RetryableBackgroundJobError("smtp_delivery_failed"),
      ),
    });
    handlers.set("lease", { execute: vi.fn(), finalizeFailure: vi.fn() });
    queue.claimNext
      .mockResolvedValueOnce({
        disposition: "execute",
        job: job({ type: "success" }),
      })
      .mockResolvedValueOnce({
        disposition: "execute",
        job: job({ type: "cancel" }),
      })
      .mockResolvedValueOnce({
        disposition: "execute",
        job: job({ type: "retry" }),
      })
      .mockResolvedValueOnce({
        disposition: "finalize-expired-lease",
        job: job({ attempts: 5, type: "lease" }),
      });
    queue.fail
      .mockResolvedValueOnce("retrying")
      .mockResolvedValueOnce("failed");
    const observedWorker = createWorker({ observer });

    await observedWorker.runOnce();
    await observedWorker.runOnce();
    await observedWorker.runOnce();
    await observedWorker.runOnce();

    expect(observer.started.mock.calls).toEqual([
      ["success"],
      ["cancel"],
      ["retry"],
    ]);
    expect(observer.finished.mock.calls).toEqual([
      ["success", "succeeded"],
      ["cancel", "cancelled"],
      ["retry", "retrying"],
      ["lease", "lease_expired"],
    ]);
  });

  it("does not let observer failures change job completion", async () => {
    queue.claimNext.mockResolvedValueOnce({
      disposition: "execute",
      job: job({ type: "known" }),
    });
    handlers.set("known", {
      execute: vi.fn().mockResolvedValue({ status: "succeeded" }),
    });
    const observedWorker = createWorker({
      observer: {
        claimFailed: () => {
          throw new Error("observer failed");
        },
        finished: () => {
          throw new Error("observer failed");
        },
        started: () => {
          throw new Error("observer failed");
        },
      },
    });

    await expect(observedWorker.runOnce()).resolves.toBe(true);

    expect(queue.complete).toHaveBeenCalledWith("job-1", observedWorker.workerId);
  });

  function createWorker(
    overrides: Partial<BackgroundJobWorkerOptions> = {},
  ) {
    return new BackgroundJobWorker({
      handlers,
      logger,
      now: () => now,
      queue,
      sleep,
      workerId: "worker-1",
      ...overrides,
    });
  }
});

function job(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
  return {
    attempts: 1,
    availableAt: 1_000,
    completedAt: null,
    createdAt: 1_000,
    dedupeKey: "dedupe-1",
    id: "job-1",
    lastErrorCode: null,
    leaseExpiresAt: 61_000,
    lockedBy: "worker-1",
    maxAttempts: 5,
    payload: {},
    status: "running",
    type: "known",
    updatedAt: 1_000,
    ...overrides,
  };
}
