import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { constants, setPriority } from "node:os";
import PQueue from "p-queue";
import { db } from "../config/db-sqlite.ts";
import type { AudioLoudnessRow } from "../db/rows.ts";

const MEASURE_TIMEOUT_MS = 60_000;

const getStmt = db.prepare<[string], AudioLoudnessRow>(
  "SELECT * FROM audio_loudness WHERE path = ?",
);
const saveStmt = db.prepare<[string, number, number, number, number, number]>(
  `INSERT INTO audio_loudness (path, size, mtime_ms, lufs, true_peak, measured_at) VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(path) DO UPDATE SET
     size = excluded.size,
     mtime_ms = excluded.mtime_ms,
     lufs = excluded.lufs,
     true_peak = excluded.true_peak,
     measured_at = excluded.measured_at`,
);

type MeasureOptions = { measureAtLowCpuPriority?: boolean };
type Loudness = { lufs: number; truePeakDbtp: number };

async function measureLoudness(
  path: string,
  { measureAtLowCpuPriority }: MeasureOptions,
): Promise<Loudness | null> {
  const child = spawn(
    "ffmpeg",
    [
      "-nostats",
      "-hide_banner",
      "-i",
      path,
      "-map",
      "0:a:0",
      "-af",
      "ebur128=framelog=quiet:peak=true",
      "-f",
      "null",
      "-",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  if (measureAtLowCpuPriority && child.pid !== undefined) {
    setPriority(child.pid, constants.priority.PRIORITY_LOW);
  }
  let log = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    log = (log + chunk).slice(-4096);
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), MEASURE_TIMEOUT_MS);
  const code = await new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  }).finally(() => clearTimeout(timer));
  const integrated = [...log.matchAll(/I:\s+(-?\d+(?:\.\d+)?) LUFS/g)].at(-1)?.[1];
  const peak = [...log.matchAll(/Peak:\s+(-?\d+(?:\.\d+)?) dBFS/g)].at(-1)?.[1];
  return code === 0 && integrated && peak
    ? { lufs: Number(integrated), truePeakDbtp: Number(peak) }
    : null;
}

const measurements = new PQueue({ concurrency: 2 });
const inflight = new Map<string, Promise<Loudness | null>>();

async function measureAndStore(path: string, options: MeasureOptions) {
  const stat = await fs.stat(path).catch(() => null);
  if (!stat?.isFile()) return null;
  const mtimeMs = Math.trunc(stat.mtimeMs);
  const stored = getStmt.get(path);
  if (stored?.size === stat.size && stored.mtime_ms === mtimeMs && stored.true_peak != null) {
    return { lufs: stored.lufs, truePeakDbtp: stored.true_peak };
  }
  const loudness = await measurements.add(() => measureLoudness(path, options));
  if (!loudness) return null;
  saveStmt.run(path, stat.size, mtimeMs, loudness.lufs, loudness.truePeakDbtp, Date.now());
  return loudness;
}

export function fileLoudness(path: string, options: MeasureOptions = {}) {
  const pending = inflight.get(path);
  if (pending) return pending;
  const next = measureAndStore(path, options).finally(() => inflight.delete(path));
  inflight.set(path, next);
  return next;
}
