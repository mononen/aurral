import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { listen, signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";

const mixDir = await mkdtemp(path.join(tmpdir(), "aurral-mix-"));
process.env.AURRAL_MIX_DIR = mixDir;

const [state, { db }, media, { default: mix }, { readMixWorkerRunSummary }] =
  await setupIsolatedBackend(
    "mix-api",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/libraryMediaStore.ts"),
    () => import("../../backend/routes/mix.ts"),
    () => import("../../backend/services/mix/mixWorkerRuns.ts"),
  );

afterAll(async () => {
  server.close();
  await cleanupIsolatedState(state);
  await rm(mixDir, { recursive: true, force: true });
});

const admin = signedInAs(testUser(1, { role: "admin" })).route("/", mix);
const listener = signedInAs(testUser(2)).route("/", mix);
const server = await listen(admin);
const address = server.address();
assert.ok(address && typeof address === "object");
const fetchAdmin = (route: string) => fetch(`http://127.0.0.1:${address.port}${route}`);
const VERSION = "1.0.0-aac";

let counter = 0;
function addTrack() {
  const name = `mix-${++counter}`;
  const artist = media.upsertLibraryArtist({ identityKey: name, name });
  const album = media.upsertLibraryAlbum({ identityKey: name, artistId: artist.id, title: name });
  const track = media.upsertLibraryTrack({ identityKey: name, title: name, artistName: name });
  media.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  const file = media.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: `/music/${name}.flac`,
    format: "flac",
    size: 1000 + counter,
    mtimeMs: 77,
    durationMs: 10_000,
  });
  assert.ok(file);
  return {
    albumId: album.id,
    trackId: track.id,
    fileId: file.id,
    path: `/music/${name}.flac`,
    size: 1000 + counter,
  };
}

const analysisFor = (file: { path: string; size: number }, size = file.size) => ({
  version: 1,
  analyzerVersion: VERSION,
  source: { path: file.path, size, mtimeMs: 77, lossless: true, codec: "flac" },
  sampleRate: 44100,
  frames: 441000,
  durationSec: 10,
  bpm: 120,
  gridConfidence: 1,
  beats: [0, 0.5, 1, 1.5],
  downbeats: [0],
  key: null,
  phrases: [0],
  curves: null,
  mixIn: [{ timeSec: 0, beat: null, score: 0 }],
  mixOut: [],
});

const upload = (
  file: { fileId: number; path: string; size: number },
  options: { size?: number; vocals?: boolean; drums?: boolean; codec?: string } = {},
) => {
  const form = new FormData();
  form.set("analysis", JSON.stringify(analysisFor(file, options.size)));
  form.set("codec", options.codec ?? "aac");
  if (options.vocals !== false) form.set("vocals", new File([Buffer.from("VOCALS")], "vocals.m4a"));
  if (options.drums !== false) form.set("drums", new File([Buffer.from("DRUMS")], "drums.m4a"));
  return admin.request(`/mix/worker/assets/${file.fileId}`, { method: "PUT", body: form });
};

const jobs = async (limit = 50) => {
  const res = await admin.request(`/mix/worker/jobs?analyzerVersion=${VERSION}&limit=${limit}`);
  assert.equal(res.status, 200);
  return ((await res.json()) as { jobs: Array<{ mediaFileId: number; sourceUrl: string }> }).jobs;
};

test("worker routes require an admin", async () => {
  assert.equal((await listener.request(`/mix/worker/jobs?analyzerVersion=${VERSION}`)).status, 403);
  assert.equal((await listener.request("/mix/worker/source/1")).status, 403);
  assert.equal((await listener.request("/mix/worker/assets/1", { method: "PUT" })).status, 403);
  assert.equal(
    (
      await listener.request("/mix/worker/failures/1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ analyzerVersion: VERSION, error: "x" }),
      })
    ).status,
    403,
  );
});

test("jobs list a new media file and reject a bad analyzer version", async () => {
  const file = addTrack();
  const listed = await jobs();
  const job = listed.find((item) => item.mediaFileId === file.fileId);
  assert.equal(job?.sourceUrl, `/api/mix/worker/source/${file.fileId}`);
  assert.equal((await admin.request("/mix/worker/jobs?analyzerVersion=nope")).status, 400);
  assert.equal(
    (await admin.request(`/mix/worker/jobs?analyzerVersion=${VERSION}&limit=51`)).status,
    400,
  );
});

test("a track without a stored mix is pending and a missing track is 404", async () => {
  const file = addTrack();
  const res = await listener.request(`/mix/tracks/${file.albumId}/${file.trackId}`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "pending", mediaFileId: file.fileId });
  assert.equal((await listener.request("/mix/tracks/999999/999999")).status, 404);
});

test("an upload for a changed source is refused", async () => {
  const file = addTrack();
  assert.equal((await upload(file, { size: file.size + 1 })).status, 409);
  assert.ok((await jobs()).some((job) => job.mediaFileId === file.fileId));
});

test("one stem alone and an invalid analysis are refused", async () => {
  const file = addTrack();
  const single = await upload(file, { drums: false });
  assert.equal(single.status, 400);
  assert.deepEqual(await single.json(), { error: "Send both stems or neither" });

  const form = new FormData();
  form.set("analysis", JSON.stringify({ ...analysisFor(file), version: 2 }));
  form.set("codec", "aac");
  const invalid = await admin.request(`/mix/worker/assets/${file.fileId}`, {
    method: "PUT",
    body: form,
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "Invalid analysis" });
});

test("a valid upload makes the track ready with fetchable stems", async () => {
  const file = addTrack();
  assert.equal((await upload(file)).status, 204);
  assert.ok(!(await jobs()).some((job) => job.mediaFileId === file.fileId));

  const res = await listener.request(`/mix/tracks/${file.albumId}/${file.trackId}`);
  const body = (await res.json()) as {
    status: string;
    mediaFileId: number;
    analysis: { analyzerVersion: string };
    stems: { codec: string; vocalsUrl: string; drumsUrl: string };
  };
  assert.equal(body.status, "ready");
  assert.equal(body.analysis.analyzerVersion, VERSION);
  assert.deepEqual(body.stems, {
    codec: "aac",
    vocalsUrl: `/mix/stems/${file.fileId}/vocals`,
    drumsUrl: `/mix/stems/${file.fileId}/drums`,
  });

  const vocals = await fetchAdmin(body.stems.vocalsUrl);
  assert.equal(vocals.status, 200);
  assert.equal(vocals.headers.get("content-type"), "audio/mp4");
  const ranged = await fetch(`http://127.0.0.1:${address.port}${body.stems.vocalsUrl}`, {
    headers: { range: "bytes=1-2" },
  });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), "OC");
  assert.equal(await vocals.text(), "VOCALS");
  assert.equal(await (await fetchAdmin(body.stems.drumsUrl)).text(), "DRUMS");
  assert.equal(
    await readFile(
      path.join(
        mixDir,
        String(file.fileId % 1000).padStart(3, "0"),
        String(file.fileId),
        "drums.m4a",
      ),
      "utf8",
    ),
    "DRUMS",
  );
});

test("an upload without stems is ready with no stem URLs", async () => {
  const file = addTrack();
  assert.equal((await upload(file, { vocals: false, drums: false })).status, 204);
  const body = (await (
    await listener.request(`/mix/tracks/${file.albumId}/${file.trackId}`)
  ).json()) as {
    status: string;
    stems: unknown;
  };
  assert.equal(body.status, "ready");
  assert.equal(body.stems, null);
  assert.equal((await fetchAdmin(`/mix/stems/${file.fileId}/vocals`)).status, 404);
});

test("a changed file makes a ready mix pending again", async () => {
  const file = addTrack();
  assert.equal((await upload(file)).status, 204);
  db.prepare("UPDATE library_media_files SET size = size + 1 WHERE id = ?").run(file.fileId);
  const body = (await (
    await listener.request(`/mix/tracks/${file.albumId}/${file.trackId}`)
  ).json()) as {
    status: string;
  };
  assert.equal(body.status, "pending");
  assert.ok((await jobs()).some((job) => job.mediaFileId === file.fileId));
});

test("failures count attempts and the job stays listed until the third", async () => {
  const file = addTrack();
  const fail = (error: string) =>
    admin.request(`/mix/worker/failures/${file.fileId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ analyzerVersion: VERSION, error }),
    });
  const listed = async () => (await jobs()).some((job) => job.mediaFileId === file.fileId);
  const attempts = () =>
    db.prepare("SELECT attempts FROM mix_assets WHERE media_file_id = ?").pluck().get(file.fileId);

  assert.equal((await fail("boom")).status, 204);
  assert.equal(attempts(), 1);
  assert.ok(await listed());
  assert.equal((await fail("boom")).status, 204);
  assert.ok(await listed());
  assert.equal((await fail("x".repeat(5000))).status, 204);
  assert.equal(attempts(), 3);
  assert.ok(!(await listed()));
  assert.equal(
    db
      .prepare("SELECT length(error) FROM mix_assets WHERE media_file_id = ?")
      .pluck()
      .get(file.fileId),
    2000,
  );
  assert.equal(
    (
      await admin.request("/mix/worker/failures/999999", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ analyzerVersion: VERSION, error: "x" }),
      })
    ).status,
    404,
  );
});

test("worker runs report the latest finished run and the latest successful one", async () => {
  const start = async () => {
    const res = await admin.request("/mix/worker/runs", { method: "POST" });
    assert.equal(res.status, 201);
    return ((await res.json()) as { runId: number }).runId;
  };
  const finish = (runId: number, outcome: string) =>
    admin.request(`/mix/worker/runs/${runId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome, uploaded: 4, failed: 1, sourceChanged: 0 }),
    });

  assert.equal((await listener.request("/mix/worker/runs", { method: "POST" })).status, 403);
  const succeeded = await start();
  assert.equal((await finish(succeeded, "deadline")).status, 204);
  assert.equal((await finish(succeeded, "completed")).status, 404);
  const successAt = readMixWorkerRunSummary().lastSuccessAt;
  assert.ok(successAt);

  const failed = await start();
  assert.equal((await finish(failed, "bogus")).status, 400);
  assert.equal((await finish(failed, "vram_unavailable")).status, 204);
  const running = await start();

  const summary = readMixWorkerRunSummary();
  assert.equal(summary.lastSuccessAt, successAt);
  assert.equal(summary.lastFinished?.outcome, "vram_unavailable");
  assert.equal(summary.lastFinished?.uploaded, 4);
  assert.equal(
    summary.lastStartedAt,
    db.prepare("SELECT started_at FROM mix_worker_runs WHERE id = ?").pluck().get(running),
  );
});
