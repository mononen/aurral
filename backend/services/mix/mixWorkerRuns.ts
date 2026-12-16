import { db } from "../../config/db-sqlite.ts";
import type { MixWorkerRunsRow } from "../../db/rows.ts";

export const MIX_WORKER_RUN_OUTCOMES = [
  "completed",
  "deadline",
  "vram_unavailable",
  "failed",
] as const;
export type MixWorkerRunOutcome = (typeof MIX_WORKER_RUN_OUTCOMES)[number];
// A run that stops at its deadline still did its work; only the backlog is left for the next run.
const SUCCESSFUL_OUTCOMES: readonly MixWorkerRunOutcome[] = ["completed", "deadline"];

type FinishedRun = {
  outcome: MixWorkerRunOutcome;
  uploaded: number;
  failed: number;
  sourceChanged: number;
};

const startStmt = db.prepare<[number]>("INSERT INTO mix_worker_runs (started_at) VALUES (?)");
const finishStmt = db.prepare<[number, string, number, number, number, number]>(
  `UPDATE mix_worker_runs
   SET finished_at = ?, outcome = ?, uploaded = ?, failed = ?, source_changed = ?
   WHERE id = ? AND finished_at IS NULL`,
);
const lastStartedStmt = db.prepare<[], Pick<MixWorkerRunsRow, "started_at">>(
  "SELECT started_at FROM mix_worker_runs ORDER BY id DESC LIMIT 1",
);
const lastFinishedStmt = db.prepare<[], MixWorkerRunsRow>(
  "SELECT * FROM mix_worker_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1",
);
const lastSuccessStmt = db.prepare<[], { finishedAt: number | null }>(
  `SELECT MAX(finished_at) AS finishedAt FROM mix_worker_runs
   WHERE outcome IN (${SUCCESSFUL_OUTCOMES.map((outcome) => `'${outcome}'`).join(",")})`,
);

export function startMixWorkerRun(now = Date.now()) {
  return Number(startStmt.run(now).lastInsertRowid);
}

export function finishMixWorkerRun(runId: number, run: FinishedRun, now = Date.now()) {
  const { changes } = finishStmt.run(
    now,
    run.outcome,
    run.uploaded,
    run.failed,
    run.sourceChanged,
    runId,
  );
  return changes > 0;
}

export function readMixWorkerRunSummary() {
  const finished = lastFinishedStmt.get();
  return {
    lastStartedAt: lastStartedStmt.get()?.started_at ?? null,
    lastSuccessAt: lastSuccessStmt.get()?.finishedAt ?? null,
    lastFinished: finished?.finished_at
      ? {
          startedAt: finished.started_at,
          finishedAt: finished.finished_at,
          outcome: finished.outcome,
          uploaded: finished.uploaded,
          failed: finished.failed,
          sourceChanged: finished.source_changed,
        }
      : null,
  };
}
