import assert from "node:assert/strict";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, test } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";

const [
  state,
  { db },
  media,
  { scheduleAudioAnalysis },
  { closeAudioAnalysisWorker, indexBatch },
  { audioAnalysisQueue },
] = await setupIsolatedBackend(
  "audio-loudness-background",
  () => import("../backend/config/db-sqlite.ts"),
  () => import("../backend/services/libraryMediaStore.ts"),
  () => import("../backend/services/audioProfiles/index.ts"),
  () => import("../backend/services/audioProfiles/worker.ts"),
  () => import("../backend/services/jobs/queues.ts"),
);
afterAll(async () => {
  await closeAudioAnalysisWorker(true);
  await cleanupIsolatedState(state);
});

function sineWav(amplitude: number, seconds = 3, rate = 44100) {
  const samples = Int16Array.from({ length: rate * seconds }, (_, index) =>
    Math.round(Math.sin((2 * Math.PI * 1000 * index) / rate) * amplitude * 32767),
  );
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([header, Buffer.from(samples.buffer)]);
}

function addLibraryFile(name: string, contents: Buffer) {
  const path = join(state.baseDir, name);
  writeFileSync(path, contents);
  const stat = statSync(path);
  const artist = media.upsertLibraryArtist({ identityKey: name, name });
  const album = media.upsertLibraryAlbum({ identityKey: name, artistId: artist.id, title: name });
  const track = media.upsertLibraryTrack({ identityKey: name, title: name, artistName: name });
  media.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  media.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "readonly",
    durationMs: 3000,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    path,
  });
  return path;
}

const pendingCount = db.prepare<[], number>("SELECT count(*) FROM loudness_pending").pluck();
const storedLufs = db
  .prepare<[string], number>("SELECT lufs FROM audio_loudness WHERE path=?")
  .pluck();
const storedPeak = db
  .prepare<[string], number>("SELECT true_peak FROM audio_loudness WHERE path=?")
  .pluck();

test("background analysis measures Library loudness before playback and queues changed files again", async () => {
  const loud = addLibraryFile("loud.wav", sineWav(0.5));
  const quiet = addLibraryFile("quiet.wav", sineWav(0.05));
  const broken = addLibraryFile("broken.flac", Buffer.alloc(4096, 7));
  assert.equal(pendingCount.get(), 3);

  for (let run = 0; run < 5 && pendingCount.get(); run++) {
    await indexBatch(8, new AbortController().signal, () => 1);
  }

  assert.equal(pendingCount.get(), 0);
  const loudLufs = storedLufs.get(loud);
  const quietLufs = storedLufs.get(quiet);
  assert.ok(loudLufs !== undefined && quietLufs !== undefined);
  assert.ok(Math.abs(loudLufs - quietLufs - 20) < 0.5, `${loudLufs} vs ${quietLufs}`);
  const loudPeak = storedPeak.get(loud);
  const quietPeak = storedPeak.get(quiet);
  assert.ok(loudPeak !== undefined && Math.abs(loudPeak + 6) < 0.5, `${loudPeak}`);
  assert.ok(quietPeak !== undefined && Math.abs(quietPeak + 26) < 0.5, `${quietPeak}`);
  assert.equal(storedLufs.get(broken), undefined);
  scheduleAudioAnalysis();
  assert.equal(audioAnalysisQueue.list().length, 0);

  db.prepare("UPDATE library_media_files SET size=size+1 WHERE path=?").run(quiet);
  db.prepare("UPDATE library_media_files SET available=0 WHERE path=?").run(loud);
  assert.equal(pendingCount.get(), 1);
  scheduleAudioAnalysis();
  assert.equal(audioAnalysisQueue.list().length, 1);
});
