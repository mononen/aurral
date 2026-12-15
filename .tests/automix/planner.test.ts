import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import type { MixAnalysis } from "../../lib/automix/analysis.ts";
import {
  difference,
  equalPowerRamp,
  incomingSourceTime,
  valueAt,
  wallTimeForSource,
  type TransitionRecipe,
} from "../../lib/automix/automation.ts";
import { compatible } from "../../lib/automix/camelot.ts";
import { planTransition, type TrackMix } from "../../lib/automix/planner.ts";

const BEAT_COUNT = 400;

function analysis(bpm: number, overrides: Partial<MixAnalysis> = {}): MixAnalysis {
  const period = 60 / bpm;
  const beats = Array.from({ length: BEAT_COUNT }, (_, k) => k * period);
  const duration = (BEAT_COUNT - 1) * period;
  return {
    version: 1,
    analyzerVersion: "1.0.0-aac",
    source: { path: "/x.flac", size: 1, mtimeMs: 1, lossless: true, codec: "flac" },
    sampleRate: 44100,
    frames: Math.round(duration * 44100),
    durationSec: duration,
    bpm,
    gridConfidence: 1,
    beats,
    downbeats: beats.map((_, k) => k).filter((k) => k % 4 === 0),
    key: { camelot: "8A", confidence: 0.9 },
    phrases: beats.map((_, k) => k).filter((k) => k % 32 === 0),
    curves: null,
    mixIn: [{ timeSec: 0, beat: 0, score: 1 }],
    mixOut: [{ timeSec: 200 * period, beat: 200, score: 1 }],
    ...overrides,
  };
}

function track(a: MixAnalysis | null, hasStems = false): TrackMix {
  return { analysis: a, durationSec: a ? a.durationSec : 200, hasStems };
}

const rateIntegral = (recipe: TransitionRecipe) => {
  const steps = recipe.rateSteps;
  let total = 0;
  for (const [k, [from, rate]] of steps.entries()) {
    total += rate * ((steps[k + 1]?.[0] ?? recipe.durationSec) - from);
  }
  return total;
};

test("120 vs 124 BPM blends with stretch ramping back to rate 1", () => {
  const recipe = planTransition({
    outgoing: track(analysis(120)),
    incoming: track(analysis(124)),
    nowSec: 0,
  });
  assert.equal(recipe.kind, "blend");
  assert.equal(recipe.outgoingStartSec, 100);
  assert.equal(recipe.durationSec, 32);
  assert.ok(Math.abs((recipe.rateSteps[0]?.[1] ?? 0) - 120 / 124) < 0.001);
  assert.equal(recipe.rateSteps.length, 17);
  assert.ok(
    Math.abs(recipe.incomingEndSec - (recipe.incomingStartSec + rateIntegral(recipe))) < 1e-9,
  );
  assert.equal(recipe.switchAtSec, 16);
  assert.equal(recipe.usesStems, false);
});

test("30% tempo gap falls back to crossfade", () => {
  const recipe = planTransition({
    outgoing: track(analysis(120)),
    incoming: track(analysis(156)),
    nowSec: 0,
  });
  assert.equal(recipe.kind, "crossfade");
  assert.equal(recipe.durationSec, 8);
  assert.equal(recipe.outgoingStartSec, 191.5);
  assert.deepEqual(recipe.automation["outgoing.low"], recipe.automation["outgoing.gain"]);
  assert.deepEqual(recipe.automation["incoming.low"], recipe.automation["incoming.gain"]);
});

test("missing analysis plays gapless at the end of the outgoing track", () => {
  const recipe = planTransition({
    outgoing: track(analysis(120)),
    incoming: track(null),
    nowSec: 0,
  });
  assert.equal(recipe.kind, "gapless");
  assert.equal(recipe.outgoingStartSec, 199.5);
  assert.equal(recipe.outgoingEndSec, 199.5);
  assert.equal(recipe.incomingEndSec, 0);
});

test("now past every mix-out candidate degrades to crossfade or gapless", () => {
  const out = track(analysis(120));
  const late = planTransition({ outgoing: out, incoming: track(analysis(124)), nowSec: 190 });
  assert.ok(late.kind === "crossfade" || late.kind === "gapless");
  const mid = planTransition({ outgoing: out, incoming: track(analysis(124)), nowSec: 80 });
  assert.equal(mid.kind, "blend");
  const past = planTransition({ outgoing: out, incoming: track(analysis(124)), nowSec: 100 });
  assert.notEqual(past.kind, "blend");
});

test("key clash without stems shortens the overlap to 16 beats", () => {
  const clashing = analysis(120, { key: { camelot: "3B", confidence: 0.9 } });
  const recipe = planTransition({
    outgoing: track(analysis(120)),
    incoming: track(clashing),
    nowSec: 0,
  });
  assert.equal(recipe.kind, "blend");
  assert.equal(recipe.durationSec, 16 * 0.5);
});

test("key clash with stems keeps a long overlap and holds incoming rest and vocals", () => {
  const clashing = analysis(120, { key: { camelot: "3B", confidence: 0.9 } });
  const recipe = planTransition({
    outgoing: track(analysis(120), true),
    incoming: track(clashing, true),
    nowSec: 0,
  });
  assert.equal(recipe.usesStems, true);
  assert.equal(recipe.durationSec, 64 * 0.5);
  assert.deepEqual(recipe.automation["incoming.rest"], [
    [0, 0],
    [24, 0],
    [32, 1],
  ]);
  assert.deepEqual(recipe.automation["incoming.vocals"], recipe.automation["incoming.rest"]);
});

test("short tail uses 32 beats", () => {
  const out = analysis(120, { mixOut: [{ timeSec: 180, beat: 360, score: 1 }] });
  const recipe = planTransition({
    outgoing: track(out),
    incoming: track(analysis(120)),
    nowSec: 0,
  });
  assert.equal(recipe.kind, "blend");
  assert.equal(recipe.durationSec, 16);
});

test("wallTimeForSource inverts incomingSourceTime", () => {
  const recipe = planTransition({
    outgoing: track(analysis(120)),
    incoming: track(analysis(126)),
    nowSec: 0,
  });
  assert.equal(recipe.kind, "blend");
  for (const t of [0, 5, 23.9, 24, 27.3, 31.99, 32]) {
    assert.ok(
      Math.abs(wallTimeForSource(recipe, incomingSourceTime(recipe, t)) - t) < 1e-9,
      `t=${t}`,
    );
  }
});

test("difference is exact at breakpoints", () => {
  const a: [number, number][] = [
    [0, 1],
    [4, 0],
  ];
  const b: [number, number][] = [
    [0, 0],
    [2, 1],
    [4, 1],
  ];
  const diff = difference(a, b);
  assert.deepEqual(
    diff.map(([t]) => t),
    [0, 2, 4],
  );
  assert.deepEqual(
    diff.map(([, v]) => v),
    [1, -0.5, -1],
  );
  assert.equal(valueAt(a, 1), 0.75);
  assert.equal(valueAt(a, 9), 0);
  assert.equal(valueAt(undefined, 3), 1);
});

test("equalPowerRamp is equal-power at the midpoint", () => {
  const down = equalPowerRamp(0, 8, 1, 0);
  const up = equalPowerRamp(0, 8, 0, 1);
  assert.equal(down.length, 9);
  assert.equal(down[0]?.[1], 1);
  assert.ok(Math.abs(down[8]?.[1] ?? 1) < 1e-12);
  assert.ok(Math.abs((down[4]?.[1] ?? 0) ** 2 + (up[4]?.[1] ?? 0) ** 2 - 1) < 1e-12);
});

test("camelot compatibility", () => {
  assert.ok(compatible("8A", "8A"));
  assert.ok(compatible("12A", "1A"));
  assert.ok(compatible("1B", "12B"));
  assert.ok(compatible("8A", "8B"));
  assert.ok(compatible("8A", "9A"));
  assert.ok(!compatible("8A", "10A"));
  assert.ok(!compatible("8A", "9B"));
});
