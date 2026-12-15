import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryMediaFilesRow, MixAssetsRow } from "../../db/rows.ts";
import { parseMixAnalysis, type MixAnalysis } from "../../../lib/automix/analysis.ts";
import { resolveLibraryTrackPath } from "../libraryReadModel.ts";
import { stemContentType, stemPath, type MixCodec, type MixStem } from "./mixStorage.ts";

const MAX_ATTEMPTS = 3;
const MAX_ERROR_LENGTH = 2000;
const CODECS: readonly MixCodec[] = ["aac", "flac"];

type MediaRow = Pick<
  LibraryMediaFilesRow,
  "id" | "path" | "size" | "mtime_ms" | "format" | "duration_ms"
>;

const jobsStmt = db.prepare<
  [string, number],
  {
    mediaFileId: number;
    path: string;
    size: number;
    mtimeMs: number | null;
    format: string | null;
  }
>(
  `SELECT media.id AS mediaFileId, media.path, media.size, media.mtime_ms AS mtimeMs, media.format
   FROM library_media_files media
   LEFT JOIN mix_assets mix ON mix.media_file_id = media.id
   WHERE media.available = 1 AND media.source IN ('aurral','readonly','flow')
     AND (mix.media_file_id IS NULL
       OR mix.path != media.path
       OR mix.size != media.size
       OR IFNULL(mix.mtime_ms, -1) != IFNULL(media.mtime_ms, -1)
       OR mix.analyzer_version != ?
       OR (mix.status = 'failed' AND mix.attempts < ${MAX_ATTEMPTS}))
   ORDER BY media.created_at DESC
   LIMIT ?`,
);
const mediaByIdStmt = db.prepare<[number], MediaRow>(
  "SELECT id, path, size, mtime_ms, format, duration_ms FROM library_media_files WHERE id = ? AND available = 1",
);
const mediaByPathStmt = db.prepare<[string], MediaRow>(
  `SELECT id, path, size, mtime_ms, format, duration_ms FROM library_media_files
   WHERE source IN ('aurral','readonly','flow') AND path = ? AND available = 1 LIMIT 1`,
);
const mixByIdStmt = db.prepare<[number], MixAssetsRow>(
  "SELECT * FROM mix_assets WHERE media_file_id = ?",
);
const readyStmt = db.prepare<
  [number, string, number, number | null, string, string, string | null, number]
>(
  `INSERT INTO mix_assets
     (media_file_id, path, size, mtime_ms, analyzer_version, status, attempts, error, analysis_json, stem_codec, updated_at)
   VALUES (?, ?, ?, ?, ?, 'ready', 0, NULL, ?, ?, ?)
   ON CONFLICT(media_file_id) DO UPDATE SET
     path = excluded.path,
     size = excluded.size,
     mtime_ms = excluded.mtime_ms,
     analyzer_version = excluded.analyzer_version,
     status = 'ready',
     attempts = 0,
     error = NULL,
     analysis_json = excluded.analysis_json,
     stem_codec = excluded.stem_codec,
     updated_at = excluded.updated_at`,
);
const failedStmt = db.prepare<[number, string, number, number | null, string, string, number]>(
  `INSERT INTO mix_assets
     (media_file_id, path, size, mtime_ms, analyzer_version, status, attempts, error, analysis_json, stem_codec, updated_at)
   VALUES (?, ?, ?, ?, ?, 'failed', 1, ?, NULL, NULL, ?)
   ON CONFLICT(media_file_id) DO UPDATE SET
     attempts = CASE
       WHEN mix_assets.analyzer_version = excluded.analyzer_version
         AND mix_assets.path = excluded.path
         AND mix_assets.size = excluded.size
         AND IFNULL(mix_assets.mtime_ms, -1) = IFNULL(excluded.mtime_ms, -1)
       THEN mix_assets.attempts + 1 ELSE 1 END,
     path = excluded.path,
     size = excluded.size,
     mtime_ms = excluded.mtime_ms,
     analyzer_version = excluded.analyzer_version,
     status = 'failed',
     error = excluded.error,
     analysis_json = NULL,
     stem_codec = NULL,
     updated_at = excluded.updated_at`,
);

const isFresh = (mix: MixAssetsRow, media: MediaRow) =>
  mix.path === media.path &&
  mix.size === media.size &&
  (mix.mtime_ms ?? null) === (media.mtime_ms ?? null);

export function listMixJobs(analyzerVersion: string, limit: number) {
  return jobsStmt.all(analyzerVersion, limit).map((job) => ({
    ...job,
    sourceUrl: `/api/mix/worker/source/${job.mediaFileId}`,
  }));
}

export const getMixSource = (mediaFileId: number) => mediaByIdStmt.get(mediaFileId) ?? null;

export type StemUpload = { vocals: File; drums: File };

async function writeUpload(file: File, target: string) {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await pipeline(file.stream(), createWriteStream(temporary));
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
  return temporary;
}

export async function storeMixAssets(
  mediaFileId: number,
  analysis: MixAnalysis,
  codec: MixCodec,
  stems: StemUpload | null,
) {
  const media = mediaByIdStmt.get(mediaFileId);
  if (!media) return "missing";
  const source = analysis.source;
  if (
    source.path !== media.path ||
    source.size !== media.size ||
    (source.mtimeMs ?? null) !== (media.mtime_ms ?? null)
  )
    return "changed";

  const targets = {
    vocals: stemPath(mediaFileId, "vocals", codec),
    drums: stemPath(mediaFileId, "drums", codec),
  };
  const staged: Array<[string, string]> = [];
  try {
    if (stems) {
      await fs.mkdir(path.dirname(targets.vocals), { recursive: true });
      for (const stem of ["vocals", "drums"] as const)
        staged.push([await writeUpload(stems[stem], targets[stem]), targets[stem]]);
    }
  } catch (error) {
    await Promise.all(staged.map(([temporary]) => fs.rm(temporary, { force: true })));
    throw error;
  }
  for (const [temporary, target] of staged) await fs.rename(temporary, target);
  await Promise.all(
    CODECS.filter((other) => !stems || other !== codec).flatMap((other) =>
      (["vocals", "drums"] as const).map((stem) =>
        fs.rm(stemPath(mediaFileId, stem, other), { force: true }),
      ),
    ),
  );
  readyStmt.run(
    mediaFileId,
    media.path,
    media.size,
    media.mtime_ms,
    analysis.analyzerVersion,
    JSON.stringify(analysis),
    stems ? codec : null,
    Date.now(),
  );
  return "stored";
}

export function recordMixFailure(mediaFileId: number, analyzerVersion: string, error: string) {
  const media = mediaByIdStmt.get(mediaFileId);
  if (!media) return false;
  failedStmt.run(
    mediaFileId,
    media.path,
    media.size,
    media.mtime_ms,
    analyzerVersion,
    error.slice(0, MAX_ERROR_LENGTH),
    Date.now(),
  );
  return true;
}

export type MixTrackInfo =
  | { status: "pending"; mediaFileId: number }
  | {
      status: "ready";
      mediaFileId: number;
      analysis: MixAnalysis;
      stems: { codec: MixCodec; vocalsUrl: string; drumsUrl: string } | null;
    };

export function getMixTrackInfo(albumId: string, trackId: string): MixTrackInfo | null {
  const filePath = resolveLibraryTrackPath(albumId, trackId);
  const media = filePath ? mediaByPathStmt.get(filePath) : undefined;
  if (!media) return null;
  const mix = mixByIdStmt.get(media.id);
  const analysis =
    mix?.status === "ready" && mix.analysis_json && isFresh(mix, media)
      ? parseMixAnalysis(JSON.parse(mix.analysis_json))
      : null;
  if (!mix || !analysis) return { status: "pending", mediaFileId: media.id };
  const codec = CODECS.find((value) => value === mix.stem_codec);
  return {
    status: "ready",
    mediaFileId: media.id,
    analysis,
    stems: codec
      ? {
          codec,
          vocalsUrl: `/mix/stems/${media.id}/vocals`,
          drumsUrl: `/mix/stems/${media.id}/drums`,
        }
      : null,
  };
}

export function getMixStem(mediaFileId: number, stem: MixStem) {
  const mix = mixByIdStmt.get(mediaFileId);
  const codec = CODECS.find((value) => value === mix?.stem_codec);
  if (mix?.status !== "ready" || !codec) return null;
  return { path: stemPath(mediaFileId, stem, codec), contentType: stemContentType(codec) };
}
