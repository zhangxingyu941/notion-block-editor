import type { AiQuotaStore } from "./postgresAiQuotaStore";

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_INTERVAL_MS = 60_000;

interface AiQuotaCleanupSchedulerOptions {
  batchSize?: number;
  intervalMs?: number;
  logger?: {
    error(event: string, details: { code: string }): void;
  };
  now?: () => number;
  quota: Pick<AiQuotaStore, "releaseExpired">;
}

export class AiQuotaCleanupScheduler {
  private readonly batchSize: number;
  private inFlight: Promise<void> | null = null;
  private readonly intervalMs: number;
  private readonly logger: NonNullable<AiQuotaCleanupSchedulerOptions["logger"]>;
  private readonly now: () => number;
  private readonly quota: AiQuotaCleanupSchedulerOptions["quota"];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: AiQuotaCleanupSchedulerOptions) {
    this.batchSize = positiveInteger(
      options.batchSize,
      DEFAULT_BATCH_SIZE,
      "AI quota cleanup batch size",
    );
    this.intervalMs = positiveInteger(
      options.intervalMs,
      DEFAULT_INTERVAL_MS,
      "AI quota cleanup interval",
    );
    this.logger = options.logger ?? { error: () => undefined };
    this.now = options.now ?? Date.now;
    this.quota = options.quota;
  }

  async start() {
    if (!this.timer) {
      this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    }
    await this.runOnce();
  }

  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.inFlight;
  }

  runOnce(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    let cleanup!: Promise<void>;
    cleanup = this.releaseOneBatch().finally(() => {
      if (this.inFlight === cleanup) this.inFlight = null;
    });
    this.inFlight = cleanup;
    return cleanup;
  }

  private async releaseOneBatch() {
    try {
      await this.quota.releaseExpired(this.now(), this.batchSize);
    } catch {
      try {
        this.logger.error("ai_quota_cleanup_failed", {
          code: "ai_quota_cleanup_failed",
        });
      } catch {
        // Cleanup and job processing must not depend on logging availability.
      }
    }
  }
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}
