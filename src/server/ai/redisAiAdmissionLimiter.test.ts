import { describe, expect, it, vi } from "vitest";
import { RedisAiAdmissionLimiter } from "./redisAiAdmissionLimiter";

describe("RedisAiAdmissionLimiter", () => {
  it("acquires and releases a stream lease without exposing raw identifiers", async () => {
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn()
        .mockResolvedValueOnce([1, 0, 45_000])
        .mockResolvedValueOnce(1),
      isOpen: true,
    };
    const limiter = new RedisAiAdmissionLimiter(client, "hash-secret");

    const lease = await limiter.acquire({
      maxConcurrentStreams: 2,
      requestsPerMinute: 10,
      runId: "run-secret",
      userId: "user-secret",
    });
    await lease.release();
    await lease.release();

    const serializedCalls = JSON.stringify(client.eval.mock.calls);
    expect(client.eval.mock.calls[0][0]).toContain("ZREMRANGEBYSCORE");
    expect(client.eval.mock.calls[0][0]).toContain("INCR");
    expect(serializedCalls).not.toContain("user-secret");
    expect(serializedCalls).not.toContain("run-secret");
    expect(client.eval).toHaveBeenCalledTimes(2);
  });

  it("maps request and concurrency rejection to a stable rate limit", async () => {
    const limiter = new RedisAiAdmissionLimiter({
      connect: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn().mockResolvedValue([0, 2, 12_500]),
      isOpen: true,
    }, "hash-secret");

    await expect(limiter.acquire({
      maxConcurrentStreams: 2,
      requestsPerMinute: 10,
      runId: "run-1",
      userId: "user-1",
    })).rejects.toMatchObject({
      code: "rate_limited",
      retryAfterSeconds: 13,
    });
  });

  it("keeps the stream lease beyond the configured provider timeout", async () => {
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn().mockResolvedValue([1, 0, 45_000]),
      isOpen: true,
    };
    const limiter = new RedisAiAdmissionLimiter(client, "hash-secret", {
      leaseTtlMs: 360_000,
      now: () => 1_000,
    });

    await limiter.acquire({
      maxConcurrentStreams: 2,
      requestsPerMinute: 10,
      runId: "run-1",
      userId: "user-1",
    });

    const options = client.eval.mock.calls[0]?.[1];
    expect(options.arguments[4]).toBe("361000");
    expect(options.arguments[6]).toBe("360000");
  });

  it("refreshes the stream lease without consuming another rate-limit request", async () => {
    const now = vi.fn()
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(65_000)
      .mockReturnValueOnce(66_000);
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn()
        .mockResolvedValueOnce([1, 0, 45_000])
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1),
      isOpen: true,
    };
    const limiter = new RedisAiAdmissionLimiter(client, "hash-secret", {
      leaseTtlMs: 360_000,
      now,
    });

    const lease = await limiter.acquire({
      maxConcurrentStreams: 2,
      requestsPerMinute: 10,
      runId: "run-1",
      userId: "user-1",
    });
    await lease.refresh();
    await lease.refresh();
    await lease.release();

    const firstRefresh = client.eval.mock.calls[1];
    const secondRefresh = client.eval.mock.calls[2];
    expect(firstRefresh[0]).toContain("ZREMRANGEBYSCORE");
    expect(firstRefresh[0]).toContain("ZCARD");
    expect(firstRefresh[0]).not.toContain("INCR");
    expect(firstRefresh[1].arguments.slice(0, 2)).toEqual(["65000", "425000"]);
    expect(secondRefresh[1].arguments.slice(0, 2)).toEqual(["66000", "426000"]);
  });

  it("fails closed when Redis returns an invalid protocol value", async () => {
    const limiter = new RedisAiAdmissionLimiter({
      connect: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn().mockResolvedValue("invalid"),
      isOpen: true,
    }, "hash-secret");

    await expect(limiter.acquire({
      maxConcurrentStreams: 2,
      requestsPerMinute: 10,
      runId: "run-1",
      userId: "user-1",
    })).rejects.toMatchObject({ code: "ai_disabled" });
  });
});
