import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from "prom-client";
import { getDatabasePool, hasDatabaseConfiguration } from "./database/pool";
import type { HttpMetrics } from "./httpObservability";
import type { ObjectStorageOperation } from "./objectStorage";
import { createAiMetrics, type AiMetrics } from "./ai/aiMetrics";

interface DatabasePoolCounts {
  idleCount: number;
  totalCount: number;
  waitingCount: number;
}

interface CreateHttpMetricsOptions {
  collectDefaultMetrics?: boolean;
  pool?: () => DatabasePoolCounts | undefined;
  registry?: Registry;
}

export interface PrometheusHttpMetrics extends HttpMetrics {
  ai: AiMetrics;
  collectDatabasePool(): void;
  contentType(): string;
  objectStorage(
    operation: ObjectStorageOperation,
    result: "success" | "failure",
  ): void;
  render(): Promise<string>;
}

interface MetricsGlobal {
  __nexusHttpMetrics?: PrometheusHttpMetrics;
}

const metricsGlobal = globalThis as typeof globalThis & MetricsGlobal;

export function createHttpMetrics(
  options: CreateHttpMetricsOptions = {},
): PrometheusHttpMetrics {
  const registry = options.registry ?? new Registry();
  const requests = new Counter({
    help: "Completed Nexus HTTP API requests",
    labelNames: ["method", "route", "status_class"],
    name: "nexus_http_requests_total",
    registers: [registry],
  });
  const duration = new Histogram({
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    help: "Nexus HTTP API request duration in seconds",
    labelNames: ["method", "route", "status_class"],
    name: "nexus_http_request_duration_seconds",
    registers: [registry],
  });
  const inFlight = new Gauge({
    help: "Nexus HTTP API requests currently in progress",
    labelNames: ["method", "route"],
    name: "nexus_http_requests_in_flight",
    registers: [registry],
  });
  const failures = new Counter({
    help: "Nexus HTTP API requests that threw an unhandled error",
    labelNames: ["method", "route"],
    name: "nexus_http_request_failures_total",
    registers: [registry],
  });
  const databaseConnections = new Gauge({
    help: "Nexus PostgreSQL pool connection counts",
    labelNames: ["state"],
    name: "nexus_database_pool_connections",
    registers: [registry],
  });
  const objectStorageOperations = new Counter({
    help: "Nexus object storage operation outcomes",
    labelNames: ["operation", "result"],
    name: "nexus_object_storage_operations_total",
    registers: [registry],
  });
  const ai = createAiMetrics(registry);

  if (options.collectDefaultMetrics !== false) {
    collectDefaultMetrics({ register: registry });
  }

  const pool = options.pool ?? databasePool;

  return {
    ai,
    collectDatabasePool() {
      const counts = pool();
      if (!counts) return;
      databaseConnections.set({ state: "total" }, counts.totalCount);
      databaseConnections.set({ state: "idle" }, counts.idleCount);
      databaseConnections.set({ state: "waiting" }, counts.waitingCount);
    },
    complete(input) {
      const labels = {
        method: input.method,
        route: input.route,
        status_class: input.statusClass,
      };
      requests.inc(labels);
      duration.observe(labels, input.durationSeconds);
    },
    contentType() {
      return registry.contentType;
    },
    fail(input) {
      failures.inc(input);
    },
    objectStorage(operation, result) {
      objectStorageOperations.inc({ operation, result });
    },
    render() {
      return registry.metrics();
    },
    start(input) {
      inFlight.inc(input);
    },
    stop(input) {
      inFlight.dec(input);
    },
  };
}

export function getHttpMetrics() {
  metricsGlobal.__nexusHttpMetrics ??= createHttpMetrics();
  return metricsGlobal.__nexusHttpMetrics;
}

export async function renderPrometheusMetrics() {
  const metrics = getHttpMetrics();
  metrics.collectDatabasePool();
  return metrics.render();
}

export function prometheusContentType() {
  return getHttpMetrics().contentType();
}

function databasePool(): DatabasePoolCounts | undefined {
  return hasDatabaseConfiguration() ? getDatabasePool() : undefined;
}
