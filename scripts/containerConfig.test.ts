// @vitest-environment node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

describe("container configuration", () => {
  it("defines healthy application services and an opt-in fake AI provider", async () => {
    const source = await readText("docker-compose.yml");
    const compose = parse(source) as {
      services?: Record<string, {
        build?: { target?: string };
        command?: string[];
        depends_on?: Record<string, { condition?: string }>;
        environment?: Record<string, unknown>;
        expose?: string[];
        healthcheck?: unknown;
        ports?: string[];
        profiles?: string[];
        volumes?: string[];
      }>;
      volumes?: Record<string, unknown>;
    } | null;
    const services = compose?.services ?? {};

    expect(Object.keys(services).sort()).toEqual([
      "ai-fake",
      "collaboration",
      "grafana",
      "migrate",
      "postgres",
      "prometheus",
      "redis",
      "web",
      "worker",
    ]);
    for (const serviceName of [
      "postgres",
      "redis",
      "web",
      "collaboration",
      "prometheus",
      "grafana",
    ]) {
      expect(services[serviceName]?.healthcheck).toBeDefined();
    }
    expect(services["ai-fake"]?.healthcheck).toBeDefined();
    expect(services["ai-fake"]?.profiles).toEqual(["ai-fake"]);
    expect(services["ai-fake"]?.build?.target).toBe("migration");
    expect(services["ai-fake"]?.command).toEqual([
      "pnpm",
      "dev:ai-fake",
      "0.0.0.0",
    ]);
    expect(services["ai-fake"]?.environment?.AI_FAKE_PORT).toBe(4010);
    expect(services["ai-fake"]?.expose).toEqual(["4010"]);
    expect(services["ai-fake"]?.ports).toEqual([
      "127.0.0.1:${AI_FAKE_PORT:-4010}:4010",
    ]);
    expect(services.migrate?.depends_on?.postgres?.condition).toBe("service_healthy");
    expect(services.migrate?.depends_on?.redis?.condition).toBe("service_healthy");
    expect(services.web?.depends_on?.migrate?.condition).toBe("service_completed_successfully");
    expect(services.web?.environment?.METRICS_TOKEN)
      .toBe("${METRICS_TOKEN:?Set METRICS_TOKEN}");
    expect(services.web?.environment?.AUTH_TRUST_PROXY)
      .toBe("${AUTH_TRUST_PROXY:-false}");
    expect(services.web?.environment?.AI_ENABLED).toBe("${AI_ENABLED:-false}");
    expect(services.web?.environment?.AI_BASE_URL).toBe("${AI_BASE_URL:-}");
    expect(services.web?.environment?.AI_API_KEY).toBe("${AI_API_KEY:-}");
    expect(services.web?.environment?.AI_REQUEST_TIMEOUT_MS)
      .toBe("${AI_REQUEST_TIMEOUT_MS:-60000}");
    expect(services.worker?.build?.target).toBe("worker");
    expect(services.worker?.depends_on?.migrate?.condition).toBe("service_completed_successfully");
    expect(services.worker?.depends_on?.postgres?.condition).toBe("service_healthy");
    expect(services.worker?.environment?.BACKGROUND_JOB_CONCURRENCY).toBe("${BACKGROUND_JOB_CONCURRENCY:-4}");
    expect(services.worker?.environment?.METRICS_TOKEN)
      .toBe("${METRICS_TOKEN:?Set METRICS_TOKEN}");
    expect(services.worker?.environment?.WORKER_METRICS_PORT).toBe(9464);
    expect(services.worker?.volumes).toContain("uploads_data:/app/server/data/uploads");
    expect(services.collaboration?.depends_on?.migrate?.condition).toBe("service_completed_successfully");
    expect(services.collaboration?.environment?.METRICS_TOKEN)
      .toBe("${METRICS_TOKEN:?Set METRICS_TOKEN}");
    expect(services.collaboration?.environment?.COLLAB_METRICS_PORT).toBe(9465);
    expect(services.prometheus?.ports).toBeUndefined();
    expect(services.grafana?.ports).toEqual([
      "127.0.0.1:${GRAFANA_PORT:-3001}:3000",
    ]);
    expect(services.grafana?.environment?.GF_SECURITY_ADMIN_PASSWORD)
      .toBe("${GRAFANA_ADMIN_PASSWORD:?Set GRAFANA_ADMIN_PASSWORD}");
    expect(Object.keys(compose?.volumes ?? {}).sort()).toEqual([
      "grafana_data",
      "postgres_data",
      "prometheus_data",
      "redis_data",
      "uploads_data",
    ]);
  });

  it("builds locked multi-stage images and runs application targets as non-root users", async () => {
    const dockerfile = await readText("Dockerfile");
    const nextConfig = await readText("next.config.mjs");
    const dockerignore = await readText(".dockerignore");
    const packageJson = JSON.parse(await readText("package.json")) as {
      packageManager?: string;
      scripts?: Record<string, string>;
    };

    expect(dockerfile).toMatch(/AS deps/i);
    expect(dockerfile).toMatch(/AS builder/i);
    expect(dockerfile).toMatch(/AS migration/i);
    expect(dockerfile).toMatch(/AS collaboration/i);
    expect(dockerfile).toMatch(/FROM deps AS worker/i);
    expect(dockerfile).toMatch(/AS runner/i);
    expect(dockerfile).toContain("pnpm install --frozen-lockfile");
    expect(dockerfile).toContain("npm install --global pnpm@10.12.1");
    expect(dockerfile).toContain("ENV NEXT_OUTPUT=standalone");
    expect(dockerfile).toContain("/app/.next/standalone");
    expect(dockerfile).toContain("/app/public ./public");
    expect(dockerfile).toMatch(/USER (node|nextjs)/);
    expect(dockerfile).toContain('CMD ["pnpm", "worker"]');
    expect(nextConfig).toContain('process.env.NEXT_OUTPUT === "standalone"');
    expect(dockerignore).toContain(".env");
    expect(dockerignore).toContain("node_modules");
    expect(dockerignore).toContain(".next");
    expect(packageJson.packageManager).toBe("pnpm@10.12.1");
    expect(packageJson.scripts?.worker).toBe("tsx scripts/background-worker.ts");
    expect(packageJson.scripts?.["dev:worker"]).toBe("tsx scripts/background-worker.ts");
    expect(packageJson.scripts?.["dev:ai-fake"])
      .toBe("tsx scripts/fake-ai-provider.ts");
  });

  it("documents a private metrics token", async () => {
    const environment = await readText(".env.example");

    expect(environment).toContain("METRICS_TOKEN=replace-with-a-long-random-metrics-token");
    expect(environment).toContain("never expose it in browser code or logs");
    expect(environment).toContain("GRAFANA_ADMIN_PASSWORD=");
    expect(environment).toContain("GRAFANA_PORT=3001");
    expect(environment).toContain("PROMETHEUS_IMAGE=prom/prometheus:v2.55.1");
    expect(environment).toContain("GRAFANA_IMAGE=grafana/grafana:11.4.0");
    expect(environment).toContain("AI_ENABLED=false");
    expect(environment).toContain("AI_REQUEST_TIMEOUT_MS=60000");
    expect(environment).toContain("AI_DAILY_TOKENS_PER_WORKSPACE=1000000");
    expect(environment).toContain("AI_FAKE_PORT=4010");
  });

  it("provisions protected Prometheus targets and five Grafana dashboards", async () => {
    const prometheusSource = await readText(
      "ops/observability/prometheus/prometheus.yml",
    );
    const prometheus = parse(prometheusSource) as {
      global?: { scrape_interval?: string };
      scrape_configs?: Array<{
        authorization?: { credentials_file?: string; type?: string };
        job_name?: string;
        metrics_path?: string;
        static_configs?: Array<{ targets?: string[] }>;
      }>;
    } | null;
    expect(prometheus?.global?.scrape_interval).toBe("15s");
    expect(prometheus?.scrape_configs?.map((job) => ({
      credentialsFile: job.authorization?.credentials_file,
      jobName: job.job_name,
      metricsPath: job.metrics_path,
      targets: job.static_configs?.flatMap((config) => config.targets ?? []),
      type: job.authorization?.type,
    }))).toEqual([
      {
        credentialsFile: "/tmp/nexus-metrics-token",
        jobName: "nexus-web",
        metricsPath: "/api/metrics",
        targets: ["web:3000"],
        type: "Bearer",
      },
      {
        credentialsFile: "/tmp/nexus-metrics-token",
        jobName: "nexus-worker",
        metricsPath: "/metrics",
        targets: ["worker:9464"],
        type: "Bearer",
      },
      {
        credentialsFile: "/tmp/nexus-metrics-token",
        jobName: "nexus-collaboration",
        metricsPath: "/metrics",
        targets: ["collaboration:9465"],
        type: "Bearer",
      },
    ]);

    const startScript = await readText(
      "ops/observability/prometheus/start-prometheus.sh",
    );
    expect(startScript).toContain("umask 077");
    expect(startScript).toContain('printf \'%s\' "$METRICS_TOKEN"');
    expect(startScript).toContain("--storage.tsdb.retention.time=15d");
    expect(startScript).toContain("exec /bin/prometheus");

    const datasource = parse(await readText(
      "ops/observability/grafana/provisioning/datasources/prometheus.yml",
    )) as { datasources?: Array<Record<string, unknown>> } | null;
    expect(datasource?.datasources?.[0]).toMatchObject({
      access: "proxy",
      isDefault: true,
      type: "prometheus",
      uid: "nexus-prometheus",
      url: "http://prometheus:9090",
    });
    const provider = parse(await readText(
      "ops/observability/grafana/provisioning/dashboards/dashboards.yml",
    )) as { providers?: Array<{ options?: { path?: string } }> } | null;
    expect(provider?.providers?.[0]?.options?.path)
      .toBe("/var/lib/grafana/dashboards");

    const dashboards = await Promise.all([
      "nexus-overview",
      "nexus-web",
      "nexus-worker",
      "nexus-collaboration",
      "nexus-ai-workbench",
    ].map(async (uid) => JSON.parse(await readText(
      `ops/observability/grafana/dashboards/${uid}.json`,
    )) as {
      panels?: Array<{ targets?: Array<{ expr?: string }> }>;
      tags?: string[];
      title?: string;
      uid?: string;
    }));
    expect(dashboards.map((dashboard) => dashboard.uid).sort()).toEqual([
      "nexus-ai-workbench",
      "nexus-collaboration",
      "nexus-overview",
      "nexus-web",
      "nexus-worker",
    ]);
    for (const dashboard of dashboards) {
      expect(dashboard.tags).toContain("nexus");
      expect(dashboard.title).toMatch(/^Nexus \/ /);
      expect(dashboard.panels?.length).toBeGreaterThan(0);
      expect(JSON.stringify(dashboard)).toContain('"uid":"nexus-prometheus"');
      for (const expression of dashboard.panels?.flatMap(
        (panel) => panel.targets?.map((target) => target.expr ?? "") ?? [],
      ) ?? []) {
        expect(expression).not.toMatch(
          /(workspace_id|document_id|room_name|user_id|request_id|error_text)\s*[=~]/,
        );
      }
    }
  });
});

async function readText(path: string) {
  return readFile(resolve(path), "utf8").catch(() => "");
}
