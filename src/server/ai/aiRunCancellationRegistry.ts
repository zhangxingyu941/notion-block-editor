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

export class AiRunCancellationRegistry {
  private readonly controllers = new Map<string, AbortController>();

  register(
    runId: string,
    externalSignal: AbortSignal,
  ): AiRunCancellationRegistration {
    if (this.controllers.has(runId)) throw new Error("AI run is already active");
    const controller = new AbortController();
    const forwardExternalAbort = () => controller.abort(externalSignal.reason);
    if (externalSignal.aborted) forwardExternalAbort();
    else externalSignal.addEventListener("abort", forwardExternalAbort, { once: true });
    this.controllers.set(runId, controller);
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
    const controller = this.controllers.get(runId);
    if (!controller) return false;
    if (!controller.signal.aborted) controller.abort(new AiRunCancelledError());
    return true;
  }

  has(runId: string) {
    return this.controllers.has(runId);
  }
}
