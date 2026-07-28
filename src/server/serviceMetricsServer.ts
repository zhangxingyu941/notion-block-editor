import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Registry } from "prom-client";

interface ServiceMetricsLogger {
  error(event: string, details: Record<string, string>): void;
}

interface ServiceMetricsEndpointOptions {
  logger?: ServiceMetricsLogger;
  registry: Registry;
  sample?: () => void | Promise<void>;
  token: string;
}

interface StartServiceMetricsServerOptions extends ServiceMetricsEndpointOptions {
  host?: string;
  port: number;
}

export function createServiceMetricsEndpoint({
  logger = {
    error(event, details) {
      console.error(JSON.stringify({ event, ...details }));
    },
  },
  registry,
  sample,
  token,
}: ServiceMetricsEndpointOptions) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "GET" || request.url !== "/metrics") {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (!hasMetricsAuthorization(request, token)) {
      response.statusCode = 401;
      response.end();
      return;
    }

    if (sample) {
      try {
        await sample();
      } catch {
        logger.error("metrics_sample_failed", { service: "metrics" });
      }
    }

    try {
      const body = await registry.metrics();
      response.statusCode = 200;
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", registry.contentType);
      response.end(body);
    } catch {
      logger.error("metrics_render_failed", { service: "metrics" });
      response.statusCode = 500;
      response.end();
    }
  };
}

export async function startServiceMetricsServer(
  options: StartServiceMetricsServerOptions,
) {
  const endpoint = createServiceMetricsEndpoint(options);
  const server = createServer((request, response) => {
    void endpoint(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;

  return {
    async close() {
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
    port: address.port,
  };
}

function hasMetricsAuthorization(request: IncomingMessage, token: string) {
  const authorization = request.headers.authorization ?? "";
  const actual = Buffer.from(authorization);
  const expected = Buffer.from("Bearer " + token);
  return token.length > 0
    && actual.length === expected.length
    && timingSafeEqual(actual, expected);
}
