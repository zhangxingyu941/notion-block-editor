import {
  prometheusContentType,
  renderPrometheusMetrics,
} from "../../../server/httpMetrics";
import { createMetricsRouteHandler } from "./handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = createMetricsRouteHandler({
  contentType: prometheusContentType,
  metricsToken: process.env.METRICS_TOKEN ?? "",
  render: renderPrometheusMetrics,
});
