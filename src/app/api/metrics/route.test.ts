import { describe, expect, it } from "vitest";
import { createMetricsRouteHandler } from "./handlers";

describe("metrics route", () => {
  it("requires the configured bearer token before rendering metrics", async () => {
    const GET = createMetricsRouteHandler({
      contentType: () => "text/plain; version=0.0.4; charset=utf-8",
      metricsToken: "metrics-test-token",
      render: async () => "nexus_http_requests_total 1\n",
    });

    expect((await GET(new Request("http://localhost/api/metrics"))).status).toBe(401);
    expect((await GET(new Request("http://localhost/api/metrics", {
      headers: { Authorization: "Bearer incorrect" },
    }))).status).toBe(401);

    const response = await GET(new Request("http://localhost/api/metrics", {
      headers: { Authorization: "Bearer metrics-test-token" },
    }));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type"))
      .toBe("text/plain; version=0.0.4; charset=utf-8");
    await expect(response.text()).resolves.toContain("nexus_http_requests_total");
  });

  it("returns the same status when the token is absent", async () => {
    const GET = createMetricsRouteHandler({
      contentType: () => "text/plain",
      metricsToken: "",
      render: async () => "unreachable",
    });

    expect((await GET(new Request("http://localhost/api/metrics", {
      headers: { Authorization: "Bearer anything" },
    }))).status).toBe(401);
  });
});
