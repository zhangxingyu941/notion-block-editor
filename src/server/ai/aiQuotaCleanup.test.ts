import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiQuotaCleanupScheduler } from "./aiQuotaCleanup";

describe("AiQuotaCleanupScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("releases one bounded batch at startup and on each interval", async () => {
    const quota = { releaseExpired: vi.fn().mockResolvedValue(0) };
    const scheduler = new AiQuotaCleanupScheduler({
      batchSize: 25,
      intervalMs: 30_000,
      now: () => 1_000,
      quota,
    });

    await scheduler.start();
    expect(quota.releaseExpired).toHaveBeenCalledWith(1_000, 25);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(quota.releaseExpired).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it("clears its timer and waits for an in-flight cleanup when stopped", async () => {
    let finishCleanup!: () => void;
    const quota = {
      releaseExpired: vi.fn(() => new Promise<number>((resolve) => {
        finishCleanup = () => resolve(0);
      })),
    };
    const scheduler = new AiQuotaCleanupScheduler({
      intervalMs: 30_000,
      quota,
    });

    const starting = scheduler.start();
    await vi.waitFor(() => expect(quota.releaseExpired).toHaveBeenCalledOnce());
    const stopping = scheduler.stop();
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    finishCleanup();
    await Promise.all([starting, stopping]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(quota.releaseExpired).toHaveBeenCalledOnce();
  });

  it("logs a fixed failure code without leaking database details", async () => {
    const logger = { error: vi.fn() };
    const scheduler = new AiQuotaCleanupScheduler({
      logger,
      quota: {
        releaseExpired: vi.fn().mockRejectedValue(
          new Error("run-secret workspace-secret"),
        ),
      },
    });

    await scheduler.start();

    expect(logger.error).toHaveBeenCalledWith("ai_quota_cleanup_failed", {
      code: "ai_quota_cleanup_failed",
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("run-secret");
    await scheduler.stop();
  });
});
