import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Registry,
} from "prom-client";
import type {
  BackgroundJobObserver,
  BackgroundJobOutcome,
} from "./backgroundJobWorker";
import type { BackgroundJobStatus } from "./backgroundJobQueue";

const JOB_STATUSES: BackgroundJobStatus[] = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
];

interface WorkerMetricsOptions {
  collectDefaultMetrics?: boolean;
  queue: {
    countByStatus(): Promise<Record<BackgroundJobStatus, number>>;
  };
  registeredJobTypes: ReadonlySet<string>;
  registry?: Registry;
}

export function createWorkerMetrics({
  collectDefaultMetrics: shouldCollectDefaults = true,
  queue,
  registeredJobTypes,
  registry = new Registry(),
}: WorkerMetricsOptions) {
  const jobs = new Counter({
    help: "Completed Nexus background job outcomes",
    labelNames: ["job_type", "outcome"],
    name: "nexus_background_jobs_total",
    registers: [registry],
  });
  const inProgress = new Gauge({
    help: "Nexus background jobs currently in progress",
    name: "nexus_background_jobs_in_progress",
    registers: [registry],
  });
  const queued = new Gauge({
    help: "Nexus background job counts by persisted status",
    labelNames: ["status"],
    name: "nexus_background_jobs_queued",
    registers: [registry],
  });
  const claimFailures = new Counter({
    help: "Nexus background job claim failures",
    name: "nexus_background_job_claim_failures_total",
    registers: [registry],
  });
  if (shouldCollectDefaults) {
    collectDefaultMetrics({ register: registry });
  }

  let active = 0;
  const knownType = (jobType: string) => (
    registeredJobTypes.has(jobType) ? jobType : "unknown"
  );
  const observer: BackgroundJobObserver = {
    claimFailed() {
      claimFailures.inc();
    },
    finished(jobType: string, outcome: BackgroundJobOutcome) {
      active = Math.max(0, active - 1);
      inProgress.set(active);
      jobs.inc({ job_type: knownType(jobType), outcome });
    },
    started() {
      active += 1;
      inProgress.set(active);
    },
  };

  return {
    observer,
    registry,
    async sample() {
      const counts = await queue.countByStatus();
      for (const status of JOB_STATUSES) {
        queued.set({ status }, counts[status]);
      }
      active = counts.running;
      inProgress.set(active);
    },
  };
}
