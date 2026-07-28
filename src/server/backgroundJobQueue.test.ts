import { describe, expect, it, vi } from "vitest";
import {
  backgroundJobRetryDelay,
  PostgresBackgroundJobQueue,
  sanitizeBackgroundJobError,
} from "./backgroundJobQueue";

describe("background job queue helpers", () => {
  it("uses the confirmed invitation retry schedule", () => {
    expect([1, 2, 3, 4].map(backgroundJobRetryDelay))
      .toEqual([5_000, 30_000, 120_000, 600_000]);
  });

  it("stores only a fixed code and bounded generic summary", () => {
    expect(sanitizeBackgroundJobError(
      new Error("SMTP failed for member@example.com token-secret"),
    )).toEqual({
      code: "background_job_failed",
      summary: "Background job execution failed",
    });
  });
});

it("constructs a queue with its configured lease", () => {
  const queue = new PostgresBackgroundJobQueue({} as never, {
    leaseMs: 12_000,
  });

  expect(queue).toBeInstanceOf(PostgresBackgroundJobQueue);
});

it("counts every queue status without returning job data", async () => {
  const query = vi.fn().mockResolvedValue({
    rows: [
      { count: "2", status: "pending" },
      { count: 1, status: "running" },
      { count: "3", status: "succeeded" },
    ],
  });
  const queue = new PostgresBackgroundJobQueue({ query } as never);

  await expect(queue.countByStatus()).resolves.toEqual({
    cancelled: 0,
    failed: 0,
    pending: 2,
    running: 1,
    succeeded: 3,
  });
  expect(query).toHaveBeenCalledWith(
    expect.stringContaining("GROUP BY status"),
  );
});
