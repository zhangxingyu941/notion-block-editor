import { describe, expect, it, vi } from "vitest";
import { createHttpObservability } from "./httpObservability";

describe("HTTP observability", () => {
  it("generates a request id and records only a static route", async () => {
    const metrics = { complete: vi.fn(), fail: vi.fn(), start: vi.fn(), stop: vi.fn() };
    const logger = { error: vi.fn(), info: vi.fn() };
    const wrapper = createHttpObservability({
      logger,
      metrics,
      now: vi.fn().mockReturnValueOnce(1_000).mockReturnValueOnce(1_042),
      requestIdFactory: () => "b5dd7ee5-3d07-45b7-91b1-4338f95f317a",
    });

    const response = await wrapper.wrap("/api/workspaces/[workspaceId]", async () =>
      new Response(null, { status: 201 }),
    )(new Request("http://localhost/api/workspaces/workspace-secret"));

    expect(response.headers.get("X-Request-Id"))
      .toBe("b5dd7ee5-3d07-45b7-91b1-4338f95f317a");
    expect(metrics.start).toHaveBeenCalledWith({
      method: "GET",
      route: "/api/workspaces/[workspaceId]",
    });
    expect(metrics.stop).toHaveBeenCalledWith({
      method: "GET",
      route: "/api/workspaces/[workspaceId]",
    });
    expect(metrics.complete).toHaveBeenCalledWith({
      durationSeconds: 0.042,
      method: "GET",
      route: "/api/workspaces/[workspaceId]",
      statusClass: "2xx",
    });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain("workspace-secret");
  });

  it("reuses a UUID request id", async () => {
    const metrics = { complete: vi.fn(), fail: vi.fn(), start: vi.fn(), stop: vi.fn() };
    const wrapper = createHttpObservability({
      logger: { error: vi.fn(), info: vi.fn() },
      metrics,
      now: () => 1_000,
    });
    const requestId = "a62480ba-788d-4d50-b8cc-c8e331f8dc68";

    const response = await wrapper.wrap("/api/auth/session", async () =>
      new Response(null, { status: 204 }),
    )(new Request("http://localhost/api/auth/session", {
      headers: { "X-Request-Id": requestId },
    }));

    expect(response.headers.get("X-Request-Id")).toBe(requestId);
  });

  it("records a fixed error code without serializing an exception message", async () => {
    const metrics = { complete: vi.fn(), fail: vi.fn(), start: vi.fn(), stop: vi.fn() };
    const logger = { error: vi.fn(), info: vi.fn() };
    const wrapper = createHttpObservability({
      logger,
      metrics,
      now: vi.fn().mockReturnValueOnce(1_000).mockReturnValueOnce(1_050),
      requestIdFactory: () => "b5dd7ee5-3d07-45b7-91b1-4338f95f317a",
    });
    const handler = wrapper.wrap("/api/auth/session", async () => {
      throw new Error("password=secret-token");
    });

    await expect(handler(new Request("http://localhost/api/auth/session", {
      headers: { "X-Request-Id": "invalid" },
      method: "POST",
    }))).rejects.toThrow("password=secret-token");

    expect(metrics.complete).toHaveBeenCalledWith({
      durationSeconds: 0.05,
      method: "POST",
      route: "/api/auth/session",
      statusClass: "5xx",
    });
    expect(metrics.fail).toHaveBeenCalledWith({
      method: "POST",
      route: "/api/auth/session",
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("secret-token");
  });

  it("keeps the default logger silent in tests", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("NODE_ENV", "test");

    const wrapper = createHttpObservability({
      now: () => 1_000,
    });
    await wrapper.wrap("/api/health", async () => new Response())(
      new Request("http://localhost/api/health"),
    );

    expect(info).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    info.mockRestore();
  });
});
