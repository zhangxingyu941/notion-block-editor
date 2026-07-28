import { randomUUID } from "node:crypto";
import {
  sanitizeBackgroundJobError,
  type BackgroundJob,
  type BackgroundJobFinalizer,
  type PostgresBackgroundJobQueue,
} from "./backgroundJobQueue";

const DEFAULT_CLEANUP_EVERY_MS = 60 * 60_000;
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_ENV_CONCURRENCY = 4;
const DEFAULT_IDLE_POLL_MS = 1_000;
const MAX_CLAIM_FAILURE_BACKOFF_MS = 30_000;

export interface BackgroundJobHandler {
  execute(job: BackgroundJob): Promise<
    { status: "cancelled" } | { status: "succeeded" }
  >;
  finalizeFailure?: BackgroundJobFinalizer;
}

export type BackgroundJobOutcome =
  | "succeeded"
  | "cancelled"
  | "retrying"
  | "failed"
  | "lease_expired";

export interface BackgroundJobObserver {
  claimFailed(): void;
  finished(jobType: string, outcome: BackgroundJobOutcome): void;
  started(jobType: string): void;
}

export class RetryableBackgroundJobError extends Error {
  readonly retryable: true = true;

  constructor(readonly code: string) {
    super(code);
    this.name = "RetryableBackgroundJobError";
  }
}

export class PermanentBackgroundJobError extends Error {
  readonly retryable: false = false;

  constructor(readonly code: string) {
    super(code);
    this.name = "PermanentBackgroundJobError";
  }
}

export function parseBackgroundJobConcurrency(value: string | undefined): number {
  if (value === undefined) return DEFAULT_ENV_CONCURRENCY;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error("BACKGROUND_JOB_CONCURRENCY must be a positive integer");
  }

  const concurrency = Number(value);
  if (!Number.isSafeInteger(concurrency)) {
    throw new Error("BACKGROUND_JOB_CONCURRENCY must be a positive integer");
  }
  return concurrency;
}

export interface BackgroundJobWorkerOptions {
  cleanupEveryMs?: number;
  concurrency?: number;
  handlers: ReadonlyMap<string, BackgroundJobHandler>;
  idlePollMs?: number;
  logger?: {
    error(event: string, details: Record<string, string | number>): void;
  };
  observer?: BackgroundJobObserver;
  now?: () => number;
  queue: Pick<
    PostgresBackgroundJobQueue,
    "cancel" | "claimNext" | "cleanup" | "complete" | "fail"
  >;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  workerId?: string;
}

export class BackgroundJobWorker {
  readonly workerId: string;

  private controller: AbortController | null = null;
  private cleanupInFlight: Promise<void> | null = null;
  private readonly cleanupEveryMs: number;
  private readonly concurrency: number;
  private readonly handlers: ReadonlyMap<string, BackgroundJobHandler>;
  private readonly idlePollMs: number;
  private lastCleanupAt: number | null = null;
  private readonly logger: NonNullable<BackgroundJobWorkerOptions["logger"]>;
  private readonly now: () => number;
  private readonly observer?: BackgroundJobObserver;
  private readonly queue: BackgroundJobWorkerOptions["queue"];
  private running: Promise<void> | null = null;
  private readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;

  constructor(options: BackgroundJobWorkerOptions) {
    this.cleanupEveryMs = positiveInteger(
      options.cleanupEveryMs,
      DEFAULT_CLEANUP_EVERY_MS,
    );
    this.concurrency = positiveInteger(options.concurrency, DEFAULT_CONCURRENCY);
    this.handlers = options.handlers;
    this.idlePollMs = positiveInteger(options.idlePollMs, DEFAULT_IDLE_POLL_MS);
    this.logger = options.logger ?? { error: () => undefined };
    this.now = options.now ?? Date.now;
    this.observer = options.observer;
    this.queue = options.queue;
    this.sleep = options.sleep ?? sleepWithAbort;
    this.workerId = options.workerId ?? `worker-${process.pid}-${randomUUID()}`;
  }

  async runOnce(): Promise<boolean> {
    await this.cleanupIfDue();
    const claim = await this.queue.claimNext(this.workerId);
    if (!claim) return false;

    const handler = this.handlers.get(claim.job.type);
    if (claim.disposition === "finalize-expired-lease") {
      await this.failJob(
        claim.job,
        new PermanentBackgroundJobError("job_lease_expired_after_final_attempt"),
        handler?.finalizeFailure,
      );
      this.notify(() => this.observer?.finished(claim.job.type, "lease_expired"));
      return true;
    }

    this.notify(() => this.observer?.started(claim.job.type));
    if (!handler) {
      const outcome = await this.failJob(
        claim.job,
        new PermanentBackgroundJobError("unknown_background_job_type"),
      );
      this.notify(() => this.observer?.finished(claim.job.type, outcome));
      return true;
    }

    let result: { status: "cancelled" } | { status: "succeeded" };
    try {
      result = await handler.execute(claim.job);
    } catch (error) {
      const outcome = await this.failJob(
        claim.job,
        failureDetails(error),
        handler.finalizeFailure,
      );
      this.notify(() => this.observer?.finished(claim.job.type, outcome));
      return true;
    }

    if (result.status === "cancelled") {
      await this.queue.cancel(claim.job.id, this.workerId);
      this.notify(() => this.observer?.finished(claim.job.type, "cancelled"));
      return true;
    }

    await this.queue.complete(claim.job.id, this.workerId);
    this.notify(() => this.observer?.finished(claim.job.type, "succeeded"));
    return true;
  }

  start(): Promise<void> {
    if (this.running) return this.running;

    this.controller = new AbortController();
    const signal = this.controller.signal;
    let running!: Promise<void>;
    running = Promise.all(
      Array.from({ length: this.concurrency }, () => this.runLoop(signal)),
    ).then(() => undefined).finally(() => {
      if (this.running === running) {
        this.controller = null;
        this.running = null;
      }
    });
    this.running = running;
    return running;
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.running;
  }

  private async cleanupIfDue() {
    const now = this.now();
    if (this.lastCleanupAt !== null && now - this.lastCleanupAt < this.cleanupEveryMs) {
      return;
    }
    if (!this.cleanupInFlight) {
      let cleanup!: Promise<void>;
      cleanup = Promise.resolve()
        .then(() => this.queue.cleanup())
        .then(() => {
          this.lastCleanupAt = this.now();
        })
        .finally(() => {
          if (this.cleanupInFlight === cleanup) this.cleanupInFlight = null;
        });
      this.cleanupInFlight = cleanup;
    }
    await this.cleanupInFlight;
  }

  private async failJob(
    job: BackgroundJob,
    error: RetryableBackgroundJobError | PermanentBackgroundJobError | {
      code: string;
      retryable: boolean;
      summary: string;
    },
    finalizer?: BackgroundJobFinalizer,
  ) {
    const details = "summary" in error ? error : failureDetails(error);
    this.logger.error("background_job_failed", {
      attempts: job.attempts,
      code: details.code,
      jobId: job.id,
      type: job.type,
      workerId: this.workerId,
    });
    return this.queue.fail(job.id, this.workerId, details, finalizer);
  }

  private async runLoop(signal: AbortSignal) {
    let claimFailures = 0;
    while (!signal.aborted) {
      try {
        const claimed = await this.runOnce();
        claimFailures = 0;
        if (!claimed && !signal.aborted) {
          await this.sleep(this.idlePollMs, signal);
        }
      } catch {
        if (signal.aborted) return;
        this.notify(() => this.observer?.claimFailed());
        const delay = Math.min(
          1_000 * 2 ** claimFailures,
          MAX_CLAIM_FAILURE_BACKOFF_MS,
        );
        claimFailures += 1;
        this.logger.error("background_job_claim_failed", {
          code: "background_job_claim_failed",
          workerId: this.workerId,
        });
        await this.sleep(delay, signal);
      }
    }
  }

  private notify(notify: () => void) {
    try {
      notify();
    } catch {
      // Observability must not change job processing.
    }
  }
}

function failureDetails(error: unknown) {
  const fallback = sanitizeBackgroundJobError(error);
  if (error instanceof RetryableBackgroundJobError) {
    return { ...fallback, code: error.code, retryable: true };
  }
  if (error instanceof PermanentBackgroundJobError) {
    return { ...fallback, code: error.code, retryable: false };
  }
  return { ...fallback, retryable: true };
}

function positiveInteger(value: number | undefined, fallback: number) {
  if (!Number.isFinite(value) || value === undefined) return fallback;
  return Math.max(1, Math.trunc(value));
}

function sleepWithAbort(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });

    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
