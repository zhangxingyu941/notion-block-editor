export class AiRunCancelledError extends Error {
  constructor() {
    super("AI run cancelled");
    this.name = "AiRunCancelledError";
  }
}

export interface AiRunCancellationRegistration {
  signal: AbortSignal;
  unregister(): void;
}

interface AiRunCancellationRegistryOptions {
  now?: () => number;
  pendingTtlMs?: number;
}

export class AiRunCancellationRegistry {
  private readonly controllers = new Map<string, AbortController>();
  private readonly now: () => number;
  private readonly pending = new Map<string, number>();
  private readonly pendingTtlMs: number;

  constructor(options: AiRunCancellationRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.pendingTtlMs = options.pendingTtlMs ?? 5 * 60_000;
    if (!Number.isSafeInteger(this.pendingTtlMs) || this.pendingTtlMs <= 0) {
      throw new Error("AI pending cancellation TTL must be a positive integer");
    }
  }

  register(
    runId: string,
    externalSignal: AbortSignal,
  ): AiRunCancellationRegistration {
    this.prunePending();
    if (this.controllers.has(runId)) throw new Error("AI run is already active");
    const controller = new AbortController();
    const forwardExternalAbort = () => controller.abort(externalSignal.reason);
    if (externalSignal.aborted) forwardExternalAbort();
    else externalSignal.addEventListener("abort", forwardExternalAbort, { once: true });
    this.controllers.set(runId, controller);
    if (this.pending.delete(runId) && !controller.signal.aborted) {
      controller.abort(new AiRunCancelledError());
    }
    let registered = true;
    return {
      signal: controller.signal,
      unregister: () => {
        if (!registered) return;
        registered = false;
        externalSignal.removeEventListener("abort", forwardExternalAbort);
        if (this.controllers.get(runId) === controller) {
          this.controllers.delete(runId);
        }
      },
    };
  }

  cancel(runId: string) {
    this.prunePending();
    const controller = this.controllers.get(runId);
    if (!controller) {
      this.pending.set(runId, this.now() + this.pendingTtlMs);
      return false;
    }
    if (!controller.signal.aborted) controller.abort(new AiRunCancelledError());
    return true;
  }

  has(runId: string) {
    return this.controllers.has(runId);
  }

  private prunePending() {
    const now = this.now();
    for (const [runId, expiresAt] of this.pending) {
      if (expiresAt <= now) this.pending.delete(runId);
    }
  }
}
