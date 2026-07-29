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
