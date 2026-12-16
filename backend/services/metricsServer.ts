import { createServer } from "node:http";
import { collectDefaultMetrics, Gauge } from "prom-client";
import { db } from "../config/db-sqlite.ts";
import { asAppError } from "../../lib/errors.ts";
import { listQueues } from "./jobs/queue.ts";
import { logger } from "./logger.ts";
import { downloadSourceLabel, metricsRegistry } from "./metrics.ts";
import { readMixWorkerRunSummary } from "./mix/mixWorkerRuns.ts";

const jobCountsStmt = db.prepare<[number], { queue: string; state: string; count: number }>(
  `SELECT queue,
     CASE WHEN state = 'running' THEN 'running' WHEN run_at <= ? THEN 'ready' ELSE 'delayed' END AS state,
     COUNT(*) AS count
   FROM jobs WHERE state IN ('pending', 'running')
   GROUP BY 1, 2`,
);
const downloadJobCountsStmt = db.prepare<
  [],
  { source: string | null; status: string; count: number }
>(
  `SELECT download_source AS source, status, COUNT(*) AS count
   FROM download_jobs
   WHERE status IN ('saved', 'pending', 'downloading', 'blocked', 'cancel_requested')
   GROUP BY 1, 2`,
);
const mixAssetCountsStmt = db.prepare<[], { status: string; count: number }>(
  "SELECT status, COUNT(*) AS count FROM mix_assets GROUP BY status",
);

const seconds = (ms: number) => ms / 1000;

function registerStateGauges() {
  const registers = [metricsRegistry];
  new Gauge({
    name: "aurral_job_queue_jobs",
    help: "Background jobs by queue: ready to run, delayed until a later time, or running.",
    labelNames: ["queue", "state"],
    registers,
    collect() {
      this.reset();
      for (const { name } of listQueues()) {
        for (const state of ["ready", "delayed", "running"]) this.set({ queue: name, state }, 0);
      }
      for (const { queue, state, count } of jobCountsStmt.all(Date.now())) {
        this.set({ queue, state }, count);
      }
    },
  });
  new Gauge({
    name: "aurral_download_jobs",
    help: "Download jobs that have not ended, by source and status. Source is none until a source takes the job.",
    labelNames: ["source", "status"],
    registers,
    collect() {
      this.reset();
      for (const { source, status, count } of downloadJobCountsStmt.all()) {
        this.inc({ source: downloadSourceLabel(source), status }, count);
      }
    },
  });
  new Gauge({
    name: "aurral_mix_assets",
    help: "Blend analyses stored, by status.",
    labelNames: ["status"],
    registers,
    collect() {
      this.reset();
      for (const { status, count } of mixAssetCountsStmt.all()) this.set({ status }, count);
    },
  });
  registerMixWorkerGauges();
}

// Labelled, so a value that does not exist yet (no run, no success) is absent instead of 0.
function registerMixWorkerGauges() {
  const registers = [metricsRegistry];
  new Gauge({
    name: "aurral_mix_worker_timestamp_seconds",
    help: "When the latest mix worker run started (last_run_start, finished or not) and finished (last_run_end), and when the latest run that completed or reached its deadline finished (last_success).",
    labelNames: ["event"],
    registers,
    collect() {
      this.reset();
      const { lastStartedAt, lastSuccessAt, lastFinished } = readMixWorkerRunSummary();
      if (lastStartedAt !== null) this.set({ event: "last_run_start" }, seconds(lastStartedAt));
      if (lastFinished) this.set({ event: "last_run_end" }, seconds(lastFinished.finishedAt));
      if (lastSuccessAt !== null) this.set({ event: "last_success" }, seconds(lastSuccessAt));
    },
  });
  new Gauge({
    name: "aurral_mix_worker_last_run_duration_seconds",
    help: "How long the latest finished mix worker run took, labelled with its outcome.",
    labelNames: ["outcome"],
    registers,
    collect() {
      this.reset();
      const { lastFinished } = readMixWorkerRunSummary();
      if (!lastFinished) return;
      this.set(
        { outcome: lastFinished.outcome ?? "unknown" },
        seconds(lastFinished.finishedAt - lastFinished.startedAt),
      );
    },
  });
  new Gauge({
    name: "aurral_mix_worker_last_run_items",
    help: "Files the latest finished mix worker run uploaded, failed, or skipped because the source changed.",
    labelNames: ["result"],
    registers,
    collect() {
      this.reset();
      const { lastFinished } = readMixWorkerRunSummary();
      if (!lastFinished) return;
      this.set({ result: "uploaded" }, lastFinished.uploaded);
      this.set({ result: "failed" }, lastFinished.failed);
      this.set({ result: "source_changed" }, lastFinished.sourceChanged);
    },
  });
}

export function startMetricsServer(port: number, host: string | undefined) {
  collectDefaultMetrics({ register: metricsRegistry });
  registerStateGauges();
  const server = createServer((request, response) => {
    if (
      request.method !== "GET" ||
      new URL(request.url ?? "/", "http://x").pathname !== "/metrics"
    ) {
      response.writeHead(404).end();
      return;
    }
    metricsRegistry.metrics().then(
      (body) => {
        response.writeHead(200, { "Content-Type": metricsRegistry.contentType }).end(body);
      },
      (error) => {
        logger.warn("system", "Couldn't collect metrics", { reason: asAppError(error)?.message });
        response.writeHead(500).end();
      },
    );
  });
  server.on("error", (error) => {
    logger.error("system", `Metrics server on port ${port} failed`, error);
  });
  server.listen({ port, host }, () => {
    logger.info("system", `Metrics on port ${port} at /metrics`);
  });
  return server;
}
