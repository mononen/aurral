import path from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as v from "valibot";
import { MIX_ANALYZER_VERSION_PATTERN, parseMixAnalysis } from "../../lib/automix/analysis.ts";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth, requireStreamAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { audioContentType } from "../services/audioFileStream.ts";
import { sendFile } from "../services/fileResponses.ts";
import {
  getMixSource,
  getMixStem,
  getMixTrackInfo,
  listMixJobs,
  recordMixFailure,
  storeMixAssets,
} from "../services/mix/mixAssets.ts";
import {
  finishMixWorkerRun,
  MIX_WORKER_RUN_OUTCOMES,
  startMixWorkerRun,
} from "../services/mix/mixWorkerRuns.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";

const mediaFileId = v.object({
  mediaFileId: v.pipe(v.string(), v.regex(/^[1-9]\d*$/), v.transform(Number)),
});
const codec = v.picklist(["aac", "flac"]);

const jobsQuery = v.object({
  analyzerVersion: v.pipe(v.string(), v.regex(MIX_ANALYZER_VERSION_PATTERN)),
  limit: v.optional(
    v.pipe(
      v.string(),
      v.regex(/^\d+$/),
      v.transform(Number),
      v.integer(),
      v.minValue(1),
      v.maxValue(50),
    ),
    "20",
  ),
});
const assetForm = v.object({
  analysis: v.string(),
  codec,
  vocals: v.optional(v.instance(File)),
  drums: v.optional(v.instance(File)),
});
const failureBody = v.object({
  analyzerVersion: v.pipe(v.string(), v.regex(MIX_ANALYZER_VERSION_PATTERN)),
  error: v.string(),
});
const runParams = v.object({
  runId: v.pipe(v.string(), v.regex(/^[1-9]\d*$/), v.transform(Number)),
});
const itemCount = v.pipe(v.number(), v.integer(), v.minValue(0));
const finishedRunBody = v.object({
  outcome: v.picklist(MIX_WORKER_RUN_OUTCOMES),
  uploaded: itemCount,
  failed: itemCount,
  sourceChanged: itemCount,
});
const stemParams = v.object({
  mediaFileId: mediaFileId.entries.mediaFileId,
  stem: v.picklist(["vocals", "drums"]),
});

const assetBodyLimit = bodyLimit({
  maxSize: 300 * 1024 ** 2,
  onError: (c) => c.json({ error: "Payload too large" }, 413),
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export default new Hono<AppEnv>()
  .basePath("/mix")
  .get("/worker/jobs", requireAuth, requireAdmin, validate("query", jobsQuery), (c) => {
    const { analyzerVersion, limit } = c.req.valid("query");
    return c.json({ jobs: listMixJobs(analyzerVersion, limit) }, 200);
  })
  .get(
    "/worker/source/:mediaFileId",
    noCache,
    requireAuth,
    requireAdmin,
    validate("param", mediaFileId),
    async (c) => {
      const media = getMixSource(c.req.valid("param").mediaFileId);
      const sent =
        media &&
        (await sendViaNode(c, sendFile, media.path, {
          contentType: audioContentType(path.extname(media.path).slice(1)),
        }));
      return sent || c.json({ error: "Media file missing" }, 404);
    },
  )
  .put(
    "/worker/assets/:mediaFileId",
    requireAuth,
    requireAdmin,
    assetBodyLimit,
    validate("param", mediaFileId),
    validate("form", assetForm),
    async (c) => {
      const { analysis: text, codec, vocals, drums } = c.req.valid("form");
      if (Boolean(vocals) !== Boolean(drums))
        return c.json({ error: "Send both stems or neither" }, 400);
      const analysis = parseMixAnalysis(parseJson(text));
      if (!analysis) return c.json({ error: "Invalid analysis" }, 400);
      const result = await storeMixAssets(
        c.req.valid("param").mediaFileId,
        analysis,
        codec,
        vocals && drums ? { vocals, drums } : null,
      );
      if (result === "missing") return c.json({ error: "Media file missing" }, 404);
      if (result === "changed") return c.json({ error: "Source changed" }, 409);
      return c.body(null, 204);
    },
  )
  .post(
    "/worker/failures/:mediaFileId",
    requireAuth,
    requireAdmin,
    validate("param", mediaFileId),
    validate("json", failureBody),
    (c) => {
      const { analyzerVersion, error } = c.req.valid("json");
      return recordMixFailure(c.req.valid("param").mediaFileId, analyzerVersion, error)
        ? c.body(null, 204)
        : c.json({ error: "Media file missing" }, 404);
    },
  )
  .post("/worker/runs", requireAuth, requireAdmin, (c) =>
    c.json({ runId: startMixWorkerRun() }, 201),
  )
  .put(
    "/worker/runs/:runId",
    requireAuth,
    requireAdmin,
    validate("param", runParams),
    validate("json", finishedRunBody),
    (c) =>
      finishMixWorkerRun(c.req.valid("param").runId, c.req.valid("json"))
        ? c.body(null, 204)
        : c.json({ error: "Run not found or already finished" }, 404),
  )
  .get("/tracks/:albumId/:trackId", requireAuth, (c) => {
    const info = getMixTrackInfo(c.req.param("albumId"), c.req.param("trackId"));
    return info ? c.json(info, 200) : c.json({ error: "Track file missing" }, 404);
  })
  .get(
    "/stems/:mediaFileId/:stem",
    noCache,
    requireStreamAuth,
    validate("param", stemParams),
    async (c) => {
      const { mediaFileId, stem } = c.req.valid("param");
      const found = getMixStem(mediaFileId, stem);
      const sent =
        found && (await sendViaNode(c, sendFile, found.path, { contentType: found.contentType }));
      return sent || c.json({ error: "Stem missing" }, 404);
    },
  );
