# M9.4 Full-Service Observability and Grafana Design

Date: 2026-07-27

## Goal

Extend the completed M9.3 Web API metrics with self-hosted Prometheus and Grafana. Operations users must be able to determine user impact, background-job health, collaboration state, and dependency failures from one dashboard, then drill into service detail dashboards.

## Scope

This slice delivers Docker Compose Prometheus and Grafana services, protected metrics endpoints for Web, worker, and collaboration services, low-cardinality metrics for background jobs, Yjs persistence, Redis transport, and object storage, four provisioned Grafana dashboards, Chinese operating documentation, and Docker acceptance coverage.

This slice does not include Alertmanager or external notification, embedded product dashboards, new product RBAC, quotas, audit-log viewing/export, security governance, backups, or recovery drills.

## Deployment

Compose adds these services:

- Prometheus remains on the internal Compose network without a host port. It scrapes Web, worker, and collaboration every 15 seconds and retains its TSDB for 15 days in a prometheus_data volume.
- Grafana maps only a loopback host port, defaulting to 3001, and persists state in a grafana_data volume. Anonymous access is disabled and GRAFANA_ADMIN_PASSWORD is required.

Web keeps its M9.3 /api/metrics route. Worker exposes GET /metrics on internal port 9464 and collaboration exposes GET /metrics on internal port 9465. These ports are never published to the host. All three endpoints require the METRICS_TOKEN Bearer token and return 401 for a missing, wrong, or empty token.

Prometheus is the only metrics scraper. Its startup script writes METRICS_TOKEN into a file inside its own container and the Prometheus scrape configuration uses that file for Authorization. Grafana reads only the Prometheus datasource and never receives the token.

METRICS_TOKEN is provided only to Web, worker, collaboration, and Prometheus. GRAFANA_ADMIN_PASSWORD is provided only to Grafana. Neither secret may appear in a browser bundle, logs, labels, dashboard JSON, committed environment files, or documentation examples.

## Metric Model

Each process has an independent prom-client registry and Node default metrics. Every application metric starts with nexus_. Labels are restricted to fixed service names, operations, states, results, and registered background job types. User, workspace, document, room, request ID, email, resource key, request body, and raw error message are prohibited in labels.

### Web

M9.3 HTTP request, latency, error, and PostgreSQL-pool metrics remain unchanged. The object-storage boundary adds:

~~~text
nexus_object_storage_operations_total{operation,result}
~~~

Operation is get, put, delete, copy, or signed_url. Result is success or failure. Unknown SDK errors are recorded only as failure without their error text.

### Worker

Worker exposes:

~~~text
nexus_background_jobs_total{job_type,outcome}
nexus_background_jobs_in_progress
nexus_background_jobs_queued{status}
nexus_background_job_claim_failures_total
~~~

Job type is an allowlisted registered handler type, currently workspace_invite_delivery; all other values become unknown. Outcome is succeeded, cancelled, retrying, failed, or lease_expired. Queue status is the aggregate count of pending, running, succeeded, failed, and cancelled rows, without job IDs, payloads, or errors.

The worker emits observer events at terminal job outcomes and claim failures. The metrics sampler aggregates queue status from PostgreSQL. Observer and sampler errors are swallowed so they cannot change acknowledgement, retry, finalizer, or worker-loop behavior.

### Collaboration

The collaboration service exposes:

~~~text
nexus_collaboration_connections
nexus_collaboration_rooms
nexus_yjs_updates_total{result}
nexus_yjs_pending_writes
nexus_redis_operations_total{operation,result}
~~~

Result is success or failure. Redis operation is publish, subscribe, connect, or unsubscribe. Connection and room gauges come from the existing in-memory collections. Yjs exposes only aggregate pending write counts and persistence result counters. Room names, workspace and document IDs, update data, and update bytes are never exported.

Redis pub/sub uses optional observers in existing recoverable-error paths. Yjs persistence uses an aggregate-only snapshot. The instrumentation cannot change authorization, optional Redis transport behavior, Yjs write ordering, flush behavior, or shutdown semantics.

## Metrics Endpoint Helper

A new shared helper serves GET /metrics from a supplied Registry, token, and read-only sampler:

- It uses the registry Prometheus content type and Cache-Control: no-store.
- It checks token presence and byte length before a timingSafeEqual comparison of the Bearer value.
- It executes the sampler before rendering. Sampler failures emit only a fixed event and still return available registry metrics.
- It binds to a requested internal port.

Web does not migrate to this helper so the proven M9.3 Next route remains stable. Worker and collaboration use it.

## Prometheus and Grafana

Prometheus has static internal targets web:3000, worker:9464, and collaboration:9465. The configuration uses the internal token file and does not depend on host ports or external service discovery.

Grafana provisioning includes a datasource whose fixed UID is nexus-prometheus and whose URL is http://prometheus:9090. It auto-imports:

1. Nexus / Operations Overview: Web P95, 5xx, request rate, queued jobs, collaboration connections, PostgreSQL waiting, Redis failures, and object-storage failures.
2. Nexus / Web: route request rate, P95, status class, and PostgreSQL pool.
3. Nexus / Worker: queue state, running jobs, outcomes, and claim failures.
4. Nexus / Collaboration: connections, rooms, Yjs pending writes/results, and Redis results.

The overview gives an initial impact assessment. The three service dashboards provide fixed-route, job-type, or operation breakdowns. Dashboard JSON contains no secret, real resource ID, or notification target.

## Failure, Rollback, and Operations

Missing METRICS_TOKEN or GRAFANA_ADMIN_PASSWORD causes Compose validation to fail. A Prometheus or Grafana failure does not stop existing business services; it appears through Compose health status and documented operating checks.

Scrape failure affects only observability. Business services continue their existing behavior, Prometheus reports the scrape as failed, and Grafana shows missing data.

For rollback, stop Prometheus scraping and Grafana access before deploying an application version without the endpoints. Only prometheus_data and grafana_data may be removed to discard observability data. PostgreSQL, Redis, and upload volumes are not part of this rollback.

## Verification

Unit tests prove protected endpoint behavior; worker outcomes, queue aggregation, and claim failures; collaboration connection/Yjs/Redis aggregation; object-storage success/failure; fixed labels; and that observer/sampler failures do not alter business behavior.

Configuration tests prove Prometheus has no host port, Grafana binds loopback, secrets reach only allowed services, required volumes and provisioning files exist, the datasource UID is stable, and all four dashboards are present.

Docker acceptance proves all services are healthy, Prometheus sees three application targets as up, a query returns metrics from each application service, Grafana provisions the datasource and four dashboards, and Grafana has no non-loopback host mapping.

Existing M9.3 endpoint authorization and E2E, TypeScript, full Vitest, PostgreSQL integration tests, Compose validation, and production build remain required gates.
