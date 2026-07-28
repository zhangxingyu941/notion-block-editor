import {
  expect,
  request as playwrightRequest,
  test,
} from "@playwright/test";

test("provisions Grafana dashboards and healthy Prometheus targets", async ({ request }) => {
  expect((await request.get("/api/health")).status()).toBe(200);
  expect((await request.get("/api/auth/session")).status()).toBe(401);
  const grafana = await playwrightRequest.newContext({
    baseURL: process.env.GRAFANA_URL ?? "http://127.0.0.1:3001",
    httpCredentials: {
      password: requiredGrafanaPassword(),
      send: "always",
      username: process.env.GRAFANA_ADMIN_USER?.trim() || "admin",
    },
  });
  try {
    expect((await grafana.get("/api/health")).status()).toBe(200);
    const datasource = await grafana.get(
      "/api/datasources/uid/nexus-prometheus",
    );
    expect(datasource.status()).toBe(200);
    expect((await datasource.json()).url).toBe("http://prometheus:9090");

    const dashboards = await grafana.get("/api/search", {
      params: { tag: "nexus", type: "dash-db" },
    });
    expect(dashboards.status()).toBe(200);
    expect((await dashboards.json()).map(
      (item: { uid: string }) => item.uid,
    ).sort()).toEqual([
      "nexus-collaboration",
      "nexus-overview",
      "nexus-web",
      "nexus-worker",
    ]);

    await expect.poll(async () => {
      const response = await prometheusGet(grafana, "/api/v1/targets");
      if (!response.ok()) return [];
      const body = await response.json() as {
        data?: { activeTargets?: Array<{
          health?: string;
          labels?: { job?: string };
        }> };
      };
      return (body.data?.activeTargets ?? []).map((target) => ({
        health: target.health,
        job: target.labels?.job,
      })).sort((left, right) => (left.job ?? "").localeCompare(right.job ?? ""));
    }, { timeout: 45_000 }).toEqual([
      { health: "up", job: "nexus-collaboration" },
      { health: "up", job: "nexus-web" },
      { health: "up", job: "nexus-worker" },
    ]);

    for (const metric of [
      "nexus_http_requests_total",
      "nexus_background_jobs_queued",
      "nexus_collaboration_connections",
    ]) {
      await expect.poll(async () => {
        const response = await prometheusGet(grafana, "/api/v1/query", {
          query: metric,
        });
        if (!response.ok()) return false;
        const body = await response.json() as {
          data?: { result?: unknown[] };
          status?: string;
        };
        return body.status === "success" && (body.data?.result?.length ?? 0) > 0;
      }, { timeout: 45_000 }).toBe(true);
    }
  } finally {
    await grafana.dispose();
  }
});

function prometheusGet(
  grafana: Awaited<ReturnType<typeof playwrightRequest.newContext>>,
  path: string,
  params?: Record<string, string>,
) {
  return grafana.get(
    `/api/datasources/proxy/uid/nexus-prometheus${path}`,
    { params },
  );
}

function requiredGrafanaPassword() {
  const password = process.env.GRAFANA_ADMIN_PASSWORD?.trim();
  if (!password) {
    throw new Error("GRAFANA_ADMIN_PASSWORD is required for observability E2E");
  }
  return password;
}
