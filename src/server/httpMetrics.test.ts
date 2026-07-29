import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { createHttpMetrics } from "./httpMetrics";

describe("HTTP Prometheus metrics", () => {
  it("renders static request labels and samples database pool connections", async () => {
    const metrics = createHttpMetrics({
      collectDefaultMetrics: false,
      pool: () => ({ idleCount: 3, totalCount: 5, waitingCount: 1 }),
      registry: new Registry(),
    });
    const request = { method: "GET", route: "/api/workspaces/[workspaceId]" };

    metrics.start(request);
    metrics.complete({ ...request, durationSeconds: 0.042, statusClass: "2xx" });
    metrics.stop(request);
    metrics.collectDatabasePool();
    const text = await metrics.render();

    expect(text).toContain('nexus_http_requests_total{method="GET",route="/api/workspaces/[workspaceId]",status_class="2xx"} 1');
    expect(text).toContain('nexus_http_requests_in_flight{method="GET",route="/api/workspaces/[workspaceId]"} 0');
    expect(text).toContain('nexus_database_pool_connections{state="total"} 5');
    expect(text).toContain('nexus_database_pool_connections{state="idle"} 3');
    expect(text).toContain('nexus_database_pool_connections{state="waiting"} 1');
    expect(text).not.toContain("workspace-secret");
  });

  it("records uncaught request failures without adding dynamic labels", async () => {
    const metrics = createHttpMetrics({
      collectDefaultMetrics: false,
      registry: new Registry(),
    });

    metrics.fail({ method: "POST", route: "/api/auth/session" });
    const text = await metrics.render();

    expect(text).toContain('nexus_http_request_failures_total{method="POST",route="/api/auth/session"} 1');
    expect(text).not.toContain("request_id");
  });

  it("records object storage outcomes with fixed labels", async () => {
    const metrics = createHttpMetrics({
      collectDefaultMetrics: false,
      registry: new Registry(),
    });

    metrics.objectStorage("put", "success");
    metrics.objectStorage("get", "failure");
    const text = await metrics.render();

    expect(text).toContain(
      'nexus_object_storage_operations_total{operation="put",result="success"} 1',
    );
    expect(text).toContain(
      'nexus_object_storage_operations_total{operation="get",result="failure"} 1',
    );
    expect(text).not.toContain("object_key");
    expect(text).not.toContain("workspace-secret");
  });

  it("renders AI metrics from the same web registry", async () => {
    const metrics = createHttpMetrics({
      collectDefaultMetrics: false,
      registry: new Registry(),
    });

    metrics.ai.request("summarize", "quota_exhausted", 0.02);
    metrics.ai.tokens("summarize", "input", 10);
    const text = await metrics.render();

    expect(text).toContain(
      'nexus_ai_requests_total{operation="summarize",outcome="quota_exhausted"} 1',
    );
    expect(text).toContain(
      'nexus_ai_tokens_total{operation="summarize",direction="input"} 10',
    );
  });
});
