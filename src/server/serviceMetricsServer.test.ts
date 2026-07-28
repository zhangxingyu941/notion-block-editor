// @vitest-environment node
import { Counter, Registry } from "prom-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServiceMetricsEndpoint,
  startServiceMetricsServer,
} from "./serviceMetricsServer";

const servers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

describe("service metrics endpoint", () => {
  it("protects exactly the metrics path with the configured bearer token", async () => {
    const registry = registryWithCounter();
    const endpoint = createServiceMetricsEndpoint({
      registry,
      token: "metrics-test-token",
    });

    expect((await invoke(endpoint, "/metrics")).status).toBe(401);
    expect((await invoke(endpoint, "/metrics", "Bearer wrong")).status).toBe(401);
    expect((await invoke(endpoint, "/health", "Bearer metrics-test-token")).status)
      .toBe(404);
    expect((await invoke(endpoint, "/metrics", "Bearer metrics-test-token", "POST")).status)
      .toBe(404);
  });

  it("samples and renders prometheus metrics without caching", async () => {
    const registry = registryWithCounter();
    const sample = vi.fn();
    const endpoint = createServiceMetricsEndpoint({
      registry,
      sample,
      token: "metrics-test-token",
    });

    const response = await invoke(endpoint, "/metrics", "Bearer metrics-test-token");

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.body).toContain("nexus_service_test_total 1");
    expect(sample).toHaveBeenCalledOnce();
  });

  it("keeps rendering when a sampler fails without logging the error", async () => {
    const registry = registryWithCounter();
    const logger = { error: vi.fn() };
    const endpoint = createServiceMetricsEndpoint({
      logger,
      registry,
      sample: () => {
        throw new Error("workspace-secret-error");
      },
      token: "metrics-test-token",
    });

    const response = await invoke(endpoint, "/metrics", "Bearer metrics-test-token");

    expect(response.status).toBe(200);
    expect(response.body).toContain("nexus_service_test_total 1");
    expect(logger.error).toHaveBeenCalledWith("metrics_sample_failed", {
      service: "metrics",
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("workspace-secret-error");
  });

  it("listens on an internal port and closes cleanly", async () => {
    const registry = registryWithCounter();
    const server = await startServiceMetricsServer({
      host: "127.0.0.1",
      port: 0,
      registry,
      token: "metrics-test-token",
    });
    servers.push(server);

    const response = await fetch(
      "http://127.0.0.1:" + server.port + "/metrics",
      { headers: { Authorization: "Bearer metrics-test-token" } },
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain("nexus_service_test_total 1");
    await server.close();
    servers.splice(servers.indexOf(server), 1);
  });
});

function registryWithCounter() {
  const registry = new Registry();
  const counter = new Counter({
    help: "Service metrics test counter",
    name: "nexus_service_test_total",
    registers: [registry],
  });
  counter.inc();
  return registry;
}

async function invoke(
  handler: ReturnType<typeof createServiceMetricsEndpoint>,
  path: string,
  authorization?: string,
  method = "GET",
) {
  let body = "";
  const headers: Record<string, string> = {};
  let statusCode = 200;
  await handler(
    {
      headers: authorization ? { authorization } : {},
      method,
      url: path,
    } as never,
    {
      end(value = "") {
        body = String(value);
      },
      get statusCode() {
        return statusCode;
      },
      set statusCode(value: number) {
        statusCode = value;
      },
      setHeader(name: string, value: string) {
        headers[name.toLowerCase()] = value;
      },
    } as never,
  );
  return { body, headers, status: statusCode };
}
