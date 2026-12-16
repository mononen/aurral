import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { Histogram } from "prom-client";
import { metricsRegistry } from "../services/metrics.ts";

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

const requestDuration = new Histogram<string>({
  name: "aurral_http_request_duration_seconds",
  help: "Time to answer HTTP requests, up to the response headers, by route template.",
  labelNames: ["method", "route", "status_class"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry],
});

// The route a request matched, as registered ("/api/artists/:mbid"), never the request path.
// Middleware registered with `use` matches every method and almost always ends in a wildcard,
// so the first other match is the route that answers. Paths that only middleware or a
// catch-all matched report the catch-all, or "unmatched".
export function routeTemplate(c: Context) {
  const routes = matchedRoutes(c);
  const route = routes.find((match) => match.method !== "ALL" || !match.path.endsWith("*"));
  return route?.path ?? "unmatched";
}

export const httpMetrics: MiddlewareHandler = async (c, next) => {
  const startedAt = performance.now();
  await next();
  requestDuration.observe(
    {
      method: METHODS.has(c.req.method) ? c.req.method : "OTHER",
      route: routeTemplate(c),
      status_class: `${Math.floor(c.res.status / 100)}xx`,
    },
    (performance.now() - startedAt) / 1000,
  );
};
