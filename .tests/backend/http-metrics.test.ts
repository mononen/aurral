import assert from "node:assert/strict";
import { Hono } from "hono";
import { test } from "vite-plus/test";
import { httpMetrics } from "../../backend/middleware/httpMetrics.ts";
import { metricsRegistry } from "../../backend/services/metrics.ts";

const guarded = new Hono()
  .basePath("/library")
  .use(async (c, next) => {
    if (c.req.header("x-denied")) return c.json({ error: "Forbidden" }, 403);
    await next();
  })
  .get("/albums/:albumId/tracks/:trackId", (c) => c.json({ id: c.req.param("trackId") }))
  .post("/albums/:albumId/broken", () => {
    throw new Error("boom");
  });

const app = new Hono()
  .use(httpMetrics)
  .use("/api/auth/login", async (_c, next) => next())
  .route("/api", guarded)
  .post("/api/auth/login", (c) => c.body(null, 204))
  .all("/rest/:method", (c) => c.text(c.req.param("method")))
  .get("*", (c) => c.text("spa"))
  .onError((_error, c) => c.json({ error: "Internal" }, 500));

async function observedRequests() {
  const metric = await metricsRegistry
    .getSingleMetric("aurral_http_request_duration_seconds")
    ?.get();
  assert.ok(metric);
  return metric.values.flatMap((value) =>
    "metricName" in value && value.metricName === "aurral_http_request_duration_seconds_count"
      ? [{ labels: value.labels, count: value.value }]
      : [],
  );
}

test("requests are labelled with the route template the request matched, never the path", async () => {
  await app.request("/api/library/albums/a1/tracks/t1");
  await app.request("/api/library/albums/a2/tracks/t2");
  await app.request("/api/library/albums/a3/tracks/t3", { headers: { "x-denied": "1" } });
  await app.request("/api/library/albums/a1/broken", { method: "POST" });
  await app.request("/api/auth/login", { method: "POST" });
  await app.request("/rest/getArtist.view", { method: "POST" });
  await app.request("/some/deep/link");
  await app.request("/nothing", { method: "DELETE" });
  await app.request("/x", { method: "PROPFIND" });

  const requests = await observedRequests();
  const find = (method: string, route: string, statusClass: string) =>
    requests.find(
      ({ labels }) =>
        labels.method === method && labels.route === route && labels.status_class === statusClass,
    )?.count;

  const trackRoute = "/api/library/albums/:albumId/tracks/:trackId";
  assert.equal(find("GET", trackRoute, "2xx"), 2);
  assert.equal(find("GET", trackRoute, "4xx"), 1, "middleware rejections keep the route");
  assert.equal(find("POST", "/api/library/albums/:albumId/broken", "5xx"), 1);
  assert.equal(find("POST", "/api/auth/login", "2xx"), 1);
  assert.equal(find("POST", "/rest/:method", "2xx"), 1);
  assert.equal(find("GET", "/*", "2xx"), 1);
  assert.equal(find("DELETE", "unmatched", "4xx"), 1);
  assert.equal(find("OTHER", "unmatched", "4xx"), 1);
  assert.ok(
    requests.every(({ labels }) => !String(labels.route).match(/a1|t1|getArtist|deep/)),
    "no request path leaks into a label",
  );
});
