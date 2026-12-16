import { Counter, Histogram, Registry } from "prom-client";
import { onRequestSettled } from "../../lib/http.ts";
import { isOwnKey } from "../../lib/ownKey.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { NATIVE_SOURCE_IDS } from "./download/downloadSource.ts";
import type { PLUGIN_SOURCE_PREFIX } from "./plugins/pluginStore.ts";

// pluginStore.ts opens the database, so the prefix is repeated here; the type keeps the two equal.
const PLUGIN_PREFIX: typeof PLUGIN_SOURCE_PREFIX = "plugin:";
const KNOWN_SOURCES = new Set<string>([...NATIVE_SOURCE_IDS, "slskd", "share"]);

export const metricsRegistry = new Registry();

// Background worker processes have no metrics server. They send these samples to the main process,
// which records them, so every counter here may be recorded from any process.
const eventMetrics = {
  aurral_download_jobs_created_total: new Counter<string>({
    name: "aurral_download_jobs_created_total",
    help: "Download jobs created, by what asked for them.",
    labelNames: ["cause"],
    registers: [metricsRegistry],
  }),
  aurral_download_jobs_finished_total: new Counter<string>({
    name: "aurral_download_jobs_finished_total",
    help: "Download jobs that reached an end state, by the source that served them and the result.",
    labelNames: ["source", "result"],
    registers: [metricsRegistry],
  }),
  aurral_source_searches_total: new Counter<string>({
    name: "aurral_source_searches_total",
    help: "Searches a download source ran for a job, by result.",
    labelNames: ["source", "result"],
    registers: [metricsRegistry],
  }),
  aurral_source_downloads_started_total: new Counter<string>({
    name: "aurral_source_downloads_started_total",
    help: "Downloads handed to a download source.",
    labelNames: ["source"],
    registers: [metricsRegistry],
  }),
  aurral_source_downloads_failed_total: new Counter<string>({
    name: "aurral_source_downloads_failed_total",
    help: "Downloads from a source that failed or whose file Aurral rejected.",
    labelNames: ["source", "reason"],
    registers: [metricsRegistry],
  }),
  aurral_upstream_requests_total: new Counter<string>({
    name: "aurral_upstream_requests_total",
    help: "HTTP requests to upstream services, by outcome.",
    labelNames: ["upstream", "outcome"],
    registers: [metricsRegistry],
  }),
  aurral_upstream_request_duration_seconds: new Histogram<string>({
    name: "aurral_upstream_request_duration_seconds",
    help: "Time from sending an upstream HTTP request to reading its whole response.",
    labelNames: ["upstream"],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [metricsRegistry],
  }),
};

type EventMetricName = keyof typeof eventMetrics;
type Labels = Record<string, string>;

export type MetricSampleMessage = {
  type: "metric-sample";
  name: EventMetricName;
  labels: Labels;
  value: number;
};

function applyMetricSample(name: EventMetricName, labels: Labels, value: number) {
  const metric = eventMetrics[name];
  if (metric instanceof Histogram) metric.observe(labels, value);
  else metric.inc(labels, value);
}

const inBackgroundWorker = Boolean(process.env.AURRAL_BACKGROUND_WORKER_GROUP);

function record(name: EventMetricName, labels: Labels, value = 1) {
  if (!inBackgroundWorker) {
    applyMetricSample(name, labels, value);
    return;
  }
  if (process.connected && process.send) {
    const message: MetricSampleMessage = { type: "metric-sample", name, labels, value };
    process.send(message);
  }
}

export function recordWorkerMetricSample(message: MetricSampleMessage) {
  const { name, labels, value } = message;
  if (!isOwnKey(eventMetrics, name) || !isRecord(labels) || !Number.isFinite(value)) return;
  if (!Object.values(labels).every((label) => typeof label === "string")) return;
  applyMetricSample(name, labels, value);
}

export function downloadSourceLabel(source: string | null | undefined) {
  if (!source) return "none";
  if (KNOWN_SOURCES.has(source) || source.startsWith(PLUGIN_PREFIX)) return source;
  return "other";
}

export const recordDownloadJobCreated = (cause: string | null | undefined) =>
  record("aurral_download_jobs_created_total", { cause: cause ?? "none" });

export type DownloadJobResult = "imported" | "reused" | "held_for_review" | "failed" | "cancelled";

export const recordDownloadJobFinished = (
  source: string | null | undefined,
  result: DownloadJobResult,
) => record("aurral_download_jobs_finished_total", { source: downloadSourceLabel(source), result });

export const recordSourceSearch = (source: string, result: "found" | "no_results" | "error") =>
  record("aurral_source_searches_total", { source: downloadSourceLabel(source), result });

export const recordSourceDownloadStarted = (source: string) =>
  record("aurral_source_downloads_started_total", { source: downloadSourceLabel(source) });

export const recordSourceDownloadFailed = (source: string, reason: "download_error" | "rejected") =>
  record("aurral_source_downloads_failed_total", { source: downloadSourceLabel(source), reason });

export function recordUpstreamRequests() {
  onRequestSettled(({ upstream, outcome, seconds }) => {
    record("aurral_upstream_requests_total", { upstream, outcome });
    record("aurral_upstream_request_duration_seconds", { upstream }, seconds);
  });
}
