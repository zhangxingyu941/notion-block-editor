import { expect, test } from "@playwright/test";

test("protects metrics and returns a correlated API response", async ({ request }) => {
  expect((await request.get("/api/health")).status()).toBe(200);
  expect((await request.get("/api/ready")).status()).toBe(200);
  expect((await request.get("/api/metrics")).status()).toBe(401);

  const requestId = "a62480ba-788d-4d50-b8cc-c8e331f8dc68";
  const session = await request.get("/api/auth/session", {
    headers: { "X-Request-Id": requestId },
  });
  expect(session.headers()["x-request-id"]).toBe(requestId);

  const metrics = await request.get("/api/metrics", {
    headers: { Authorization: `Bearer ${requiredMetricsToken()}` },
  });
  expect(metrics.status()).toBe(200);
  expect(metrics.headers()["content-type"] ?? "").toContain("text/plain");
  const text = await metrics.text();
  expect(text).toContain("nexus_http_requests_total");
  expect(text).toContain('route="/api/auth/session"');
  expect(text).not.toContain(requestId);
});

function requiredMetricsToken() {
  const token = process.env.METRICS_TOKEN?.trim();
  if (!token) throw new Error("METRICS_TOKEN is required for observability E2E");
  return token;
}
