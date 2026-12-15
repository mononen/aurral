import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { MIX_ANALYZER_VERSION_PATTERN, parseMixAnalysis } from "../../lib/automix/analysis.ts";

const analysis = () => ({
  version: 1,
  analyzerVersion: "1.0.0-aac",
  source: { path: "/music/a.flac", size: 10, mtimeMs: 5, lossless: true, codec: "flac" },
  sampleRate: 44100,
  frames: 441000,
  durationSec: 10,
  bpm: 120,
  gridConfidence: 0.9,
  beats: [0, 0.5, 1, 1.5, 2],
  downbeats: [0, 4],
  key: { camelot: "8B", confidence: 0.5 },
  phrases: [0],
  curves: { hopSec: 0.5, energy: [0.1], vocals: [0], drums: [0.2] },
  mixIn: [{ timeSec: 0, beat: 0, score: 1 }],
  mixOut: [{ timeSec: 1.5, beat: 3, score: 0.5 }],
});

test("a well-formed analysis parses", () => {
  assert.deepEqual(parseMixAnalysis(analysis()), analysis());
});

test("worker versions match the pattern and others do not", () => {
  assert.ok(MIX_ANALYZER_VERSION_PATTERN.test("1.0.0-flac"));
  assert.ok(!MIX_ANALYZER_VERSION_PATTERN.test("1.0.0"));
});

test("malformed analyses are rejected", () => {
  assert.equal(parseMixAnalysis({ ...analysis(), beats: [0, 1, 1, 2, 3] }), null);
  assert.equal(parseMixAnalysis({ ...analysis(), beats: [0, 2, 1] }), null);
  assert.equal(parseMixAnalysis({ ...analysis(), downbeats: [0, 5] }), null);
  assert.equal(parseMixAnalysis({ ...analysis(), phrases: [-1] }), null);
  assert.equal(parseMixAnalysis({ ...analysis(), analyzerVersion: "1.0" }), null);
  assert.equal(parseMixAnalysis({ ...analysis(), analyzerVersion: "shuffle" }), null);
  assert.equal(parseMixAnalysis({ ...analysis(), version: 2 }), null);
  assert.equal(parseMixAnalysis({ ...analysis(), beats: ["0"] }), null);
  assert.equal(parseMixAnalysis(null), null);
});
