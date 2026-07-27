import { randomUUID } from "node:crypto";
import { getHttpMetrics } from "./httpMetrics";

export interface HttpMetrics {
  complete(input: {
    durationSeconds: number;
    method: string;
    route: string;
    statusClass: "2xx" | "3xx" | "4xx" | "5xx";
  }): void;
  fail(input: { method: string; route: string }): void;
  start(input: { method: string; route: string }): void;
  stop(input: { method: string; route: string }): void;
}

interface HttpLogger {
  error(event: string, details: Record<string, unknown>): void;
  info(event: string, details: Record<string, unknown>): void;
}

interface HttpObservabilityOptions {
  logger?: HttpLogger;
  metrics?: HttpMetrics;
  now?: () => number;
  requestIdFactory?: () => string;
}

type RouteHandler = (request: Request) => Response | Promise<Response>;
type ContextualRouteHandler<Context> = (
  request: Request,
  context: Context,
) => Response | Promise<Response>;
type UnsafeRouteHandler = (
  request: Request,
  context?: unknown,
) => Response | Promise<Response>;

interface HttpRouteWrapper {
  (route: string, handler: RouteHandler): RouteHandler;
  <Context>(
    route: string,
    handler: ContextualRouteHandler<Context>,
  ): ContextualRouteHandler<Context>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CONSOLE_LOGGER: HttpLogger = {
  error(event, details) {
    console.error(JSON.stringify({ event, ...details }));
  },
  info(event, details) {
    console.info(JSON.stringify({ event, ...details }));
  },
};

const NOOP_LOGGER: HttpLogger = {
  error: () => undefined,
  info: () => undefined,
};

export function createHttpObservability(options: HttpObservabilityOptions = {}) {
  const logger = options.logger ?? (process.env.NODE_ENV === "test"
    ? NOOP_LOGGER
    : CONSOLE_LOGGER);
  const metrics = options.metrics ?? getHttpMetrics();
  const now = options.now ?? Date.now;
  const requestIdFactory = options.requestIdFactory ?? randomUUID;

  const wrap = ((route: string, handler: UnsafeRouteHandler) => {
    return async (request: Request, context?: unknown) => {
        const requestId = requestIdFor(request, requestIdFactory);
        const input = { method: request.method, route };
        const startedAt = now();
        metrics.start(input);

        try {
          const response = await handler(request, context);
          const durationSeconds = elapsedSeconds(startedAt, now());
          response.headers.set("X-Request-Id", requestId);
          metrics.complete({ ...input, durationSeconds, statusClass: statusClass(response.status) });
          logger.info("http_request_completed", {
            durationMs: Math.round(durationSeconds * 1_000),
            level: "info",
            requestId,
            service: "web",
            status: response.status,
            ...input,
          });
          return response;
        } catch (error) {
          const durationSeconds = elapsedSeconds(startedAt, now());
          metrics.complete({ ...input, durationSeconds, statusClass: "5xx" });
          metrics.fail(input);
          logger.error("http_request_failed", {
            durationMs: Math.round(durationSeconds * 1_000),
            errorCode: "unhandled_api_error",
            level: "error",
            requestId,
            service: "web",
            status: 500,
            ...input,
          });
          throw error;
        } finally {
          metrics.stop(input);
        }
    };
  }) as HttpRouteWrapper;

  return { wrap };
}

export const withApiObservability = createHttpObservability().wrap;

function elapsedSeconds(startedAt: number, finishedAt: number) {
  return Math.max(finishedAt - startedAt, 0) / 1_000;
}

function requestIdFor(request: Request, requestIdFactory: () => string) {
  const requestId = request.headers.get("X-Request-Id");
  return requestId && UUID_PATTERN.test(requestId) ? requestId : requestIdFactory();
}

function statusClass(status: number): "2xx" | "3xx" | "4xx" | "5xx" {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  return "5xx";
}
