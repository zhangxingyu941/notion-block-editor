import { describe, expect, it } from "vitest";
import {
  AiRunCancellationRegistry,
  AiRunCancelledError,
} from "./aiRunCancellationRegistry";

describe("AiRunCancellationRegistry", () => {
  it("aborts a registered run exactly once and unregisters it", () => {
    const registry = new AiRunCancellationRegistry();
    const registration = registry.register(
      "run-1",
      new AbortController().signal,
    );

    expect(registry.cancel("run-1")).toBe(true);
    expect(registry.cancel("run-1")).toBe(true);
    expect(registration.signal.aborted).toBe(true);
    expect(registration.signal.reason).toBeInstanceOf(AiRunCancelledError);

    registration.unregister();
    expect(registry.cancel("run-1")).toBe(false);
  });

  it("forwards request disconnects into the registered signal", () => {
    const registry = new AiRunCancellationRegistry();
    const request = new AbortController();
    const registration = registry.register("run-1", request.signal);
    const reason = new DOMException("client disconnected", "AbortError");

    request.abort(reason);

    expect(registration.signal.aborted).toBe(true);
    expect(registration.signal.reason).toBe(reason);
  });

  it("applies a cancellation requested before the run registers", () => {
    const registry = new AiRunCancellationRegistry();

    expect(registry.cancel("run-pending")).toBe(false);
    const registration = registry.register(
      "run-pending",
      new AbortController().signal,
    );

    expect(registration.signal.aborted).toBe(true);
    expect(registration.signal.reason).toBeInstanceOf(AiRunCancelledError);
  });

  it("rejects two active registrations for the same run", () => {
    const registry = new AiRunCancellationRegistry();
    registry.register("run-1", new AbortController().signal);

    expect(() => registry.register("run-1", new AbortController().signal))
      .toThrow("AI run is already active");
  });
});
