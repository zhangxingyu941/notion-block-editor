import { timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

interface MetricsRouteDependencies {
  contentType: () => string;
  metricsToken: string;
  render: () => Promise<string>;
}

export function createMetricsRouteHandler(dependencies: MetricsRouteDependencies) {
  return async (request: Request) => {
    if (!hasMetricsAuthorization(request, dependencies.metricsToken)) {
      return new Response(null, { status: 401 });
    }

    return new Response(await dependencies.render(), {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": dependencies.contentType(),
      },
    });
  };
}

function hasMetricsAuthorization(request: Request, metricsToken: string) {
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${metricsToken}`);
  return metricsToken.length > 0
    && actual.length === expected.length
    && timingSafeEqual(actual, expected);
}
