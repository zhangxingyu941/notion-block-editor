// @vitest-environment node
import { Registry } from "prom-client";
import { describe, expect, it, vi } from "vitest";
import { createWorkerMetrics } from "./workerMetrics";

describe("worker prometheus metrics", () => {
  it("records fixed lifecycle outcomes and aggregate queue states", async () => {
    const registry = new Registry();
    const countByStatus = vi.fn().mockResolvedValue({
      cancelled: 0,
      failed: 1,
      pending: 2,
      running: 1,
      succeeded: 3,
    });
    const metrics = createWorkerMetrics({
      collectDefaultMetrics: false,
      queue: { countByStatus },
      registeredJobTypes: new Set(["known"]),
      registry,
    });

    metrics.observer.started("known");
    metrics.observer.finished("known", "succeeded");
    metrics.observer.started("private-job-type");
    metrics.observer.finished("private-job-type", "failed");
    metrics.observer.claimFailed();
    await metrics.sample();
    const text = await registry.metrics();

    expect(text).toContain(
      'nexus_background_jobs_total{job_type="known",outcome="succeeded"} 1',
    );
    expect(text).toContain(
      'nexus_background_jobs_total{job_type="unknown",outcome="failed"} 1',
    );
    expect(text).toContain("nexus_background_jobs_in_progress 1");
    expect(text).toContain(
      'nexus_background_jobs_queued{status="pending"} 2',
    );
    expect(text).toContain("nexus_background_job_claim_failures_total 1");
    expect(text).not.toContain("private-job-type");
    expect(countByStatus).toHaveBeenCalledOnce();
  });
});
