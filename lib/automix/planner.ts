// Pocket vendors this folder (scripts/sync-automix.mjs). Import only from lib/automix/.

import type { MixAnalysis, MixCandidate } from "./analysis.ts";
import {
  equalPowerRamp,
  incomingSourceTime,
  type Points,
  type TransitionRecipe,
} from "./automation.ts";
import { compatible } from "./camelot.ts";

export type { AutomationParam, Points, TransitionRecipe } from "./automation.ts";

export type TrackMix = { analysis: MixAnalysis | null; durationSec: number; hasStems: boolean };

const LEAD = 15;
const BLEND_BEATS = 64;
const SHORT_BEATS = 32;
const CLASH_BEATS = 16;
const MAX_TEMPO = 0.08;
const MIN_GRID = 0.6;
const MIN_KEY = 0.3;
// Vocal curves are RMS relative to the mix's loudest hop: sung sections average about 0.2,
// instrumentals stay under 0.05 (measured on the first 49 library analyses).
const VOCAL = 0.1;
const CROSSFADE = 8;
const LOW_SWAP = [0.45, 0.55] as const;
const RATE_STEPS = 16;
const MIX_IN_MAX_SEC = 60;
const MIX_IN_TAIL_BEATS = 16;

/** Beat indices are validated by parseMixAnalysis; NaN only guards a hand-built analysis. */
const beatAt = (analysis: MixAnalysis, index: number) => analysis.beats[index] ?? Number.NaN;

const gapless = (outgoing: TrackMix): TransitionRecipe => ({
  kind: "gapless",
  outgoingStartSec: outgoing.durationSec,
  outgoingEndSec: outgoing.durationSec,
  incomingStartSec: 0,
  incomingEndSec: 0,
  durationSec: 0,
  switchAtSec: 0,
  rateSteps: [[0, 1]],
  usesStems: false,
  automation: {},
});

function crossfade(outgoing: TrackMix, nowSec: number): TransitionRecipe {
  const durationSec = CROSSFADE;
  const outgoingStartSec = outgoing.durationSec - durationSec;
  if (outgoingStartSec < nowSec + LEAD) return gapless(outgoing);
  const out = equalPowerRamp(0, durationSec, 1, 0);
  const inn = equalPowerRamp(0, durationSec, 0, 1);
  return {
    kind: "crossfade",
    outgoingStartSec,
    outgoingEndSec: outgoing.durationSec,
    incomingStartSec: 0,
    incomingEndSec: durationSec,
    durationSec,
    switchAtSec: durationSec / 2,
    rateSteps: [[0, 1]],
    usesStems: false,
    automation: {
      "outgoing.gain": out,
      "incoming.gain": inn,
      "outgoing.low": out,
      "incoming.low": inn,
    },
  };
}

function curveMean(
  analysis: MixAnalysis,
  curve: "vocals" | "drums",
  fromSec: number,
  toSec: number,
): number {
  const curves = analysis.curves;
  if (!curves || curves[curve].length === 0) return 0;
  const values = curves[curve];
  const last = values.length - 1;
  const clamp = (t: number) => Math.min(last, Math.max(0, Math.floor(t / curves.hopSec)));
  const first = clamp(fromSec);
  const end = clamp(toSec);
  if (end < first) return 0;
  let sum = 0;
  for (let k = first; k <= end; k++) sum += values[k] ?? 0;
  return sum / (end - first + 1);
}

function keysClash(a: MixAnalysis, b: MixAnalysis): boolean {
  return (
    a.key !== null &&
    b.key !== null &&
    a.key.confidence >= MIN_KEY &&
    b.key.confidence >= MIN_KEY &&
    !compatible(a.key.camelot, b.key.camelot)
  );
}

function rankCandidates(
  candidates: MixCandidate[],
  maxTimeSec = Infinity,
): Array<{ beat: number; timeSec: number; score: number }> {
  return candidates
    .flatMap(({ beat, timeSec, score }) =>
      beat !== null && timeSec <= maxTimeSec ? [{ beat, timeSec, score }] : [],
    )
    .sort((x, y) => y.score - x.score || x.timeSec - y.timeSec);
}

function pickMixOut(
  a: MixAnalysis,
  nowSec: number,
  lengthFor: (beat: number) => number,
): { beat: number; n: number } | null {
  const usable = (beat: number): { beat: number; n: number } | null => {
    const n = lengthFor(beat);
    return beatAt(a, beat) >= nowSec + LEAD && beat + n < a.beats.length ? { beat, n } : null;
  };
  if (a.mixOut.length > 0) {
    for (const candidate of rankCandidates(a.mixOut)) {
      const found = usable(candidate.beat);
      if (found) return found;
    }
    return null;
  }
  for (let k = a.phrases.length - 1; k >= 0; k--) {
    const found = usable(a.phrases[k] ?? -1);
    if (found) return found;
  }
  return null;
}

function pickMixIn(b: MixAnalysis, n: number): number | null {
  for (const { beat } of rankCandidates(b.mixIn, MIX_IN_MAX_SEC)) {
    if (beat + n + MIX_IN_TAIL_BEATS < b.beats.length) return beat;
  }
  const fallback = b.downbeats[0] ?? 0;
  return fallback + n < b.beats.length ? fallback : null;
}

function beatmatchable(a: MixAnalysis, b: MixAnalysis): boolean {
  return (
    a.bpm !== null && b.bpm !== null && a.gridConfidence >= MIN_GRID && b.gridConfidence >= MIN_GRID
  );
}

function blendLength(a: MixAnalysis, beat: number, shorten: boolean): number {
  if (shorten) return CLASH_BEATS;
  return beat + BLEND_BEATS < a.beats.length ? BLEND_BEATS : SHORT_BEATS;
}

function addStemAutomation(
  recipe: TransitionRecipe,
  a: MixAnalysis,
  b: MixAnalysis,
  clash: boolean,
): void {
  const D = recipe.durationSec;
  const { automation } = recipe;
  const outVocals = curveMean(
    a,
    "vocals",
    recipe.outgoingStartSec + 0.25 * D,
    recipe.outgoingEndSec,
  );
  if (outVocals > VOCAL) {
    automation["outgoing.vocals"] = [
      [0, 1],
      [0.25 * D, 1],
      [0.5 * D, 0],
      [D, 0],
    ];
  }
  const inVocals = curveMean(b, "vocals", recipe.incomingStartSec, recipe.incomingEndSec);
  const vocalsIn = (): Points => [
    [0, 0],
    [0.75 * D, 0],
    [D, 1],
  ];
  if (clash) {
    automation["incoming.rest"] = vocalsIn();
    automation["incoming.vocals"] = vocalsIn();
  } else if (inVocals > VOCAL) {
    automation["incoming.vocals"] = vocalsIn();
  }
}

/** Null when the local tempo ratio is outside the stretch range. */
function buildBlend(
  a: MixAnalysis,
  b: MixAnalysis,
  plan: { o: number; i: number; n: number; usesStems: boolean; clash: boolean },
): TransitionRecipe | null {
  const { o, i, n } = plan;
  const outgoingStartSec = beatAt(a, o);
  const outgoingEndSec = beatAt(a, o + n);
  const D = outgoingEndSec - outgoingStartSec;
  const r = (beatAt(b, i + n) - beatAt(b, i)) / n / (D / n);
  if (!(r >= 1 - MAX_TEMPO && r <= 1 + MAX_TEMPO)) return null;

  const rateSteps: Array<[number, number]> = [[0, r]];
  for (let k = 0; k < RATE_STEPS; k++) {
    rateSteps.push([
      0.75 * D + (0.25 * D * k) / RATE_STEPS,
      r + ((1 - r) * (k + 0.5)) / RATE_STEPS,
    ]);
  }
  const [swapFrom, swapTo] = LOW_SWAP;
  const recipe: TransitionRecipe = {
    kind: "blend",
    outgoingStartSec,
    outgoingEndSec,
    incomingStartSec: beatAt(b, i),
    incomingEndSec: 0,
    durationSec: D,
    switchAtSec: 0.5 * D,
    rateSteps,
    usesStems: plan.usesStems,
    automation: {
      "incoming.gain": [...equalPowerRamp(0, 0.25 * D, 0, 1), [D, 1]],
      "outgoing.gain": [[0, 1], [0.5 * D, 1], ...equalPowerRamp(0.5 * D, 0.75 * D, 1, 0), [D, 0]],
      "outgoing.low": [[0, 1], ...equalPowerRamp(swapFrom * D, swapTo * D, 1, 0), [D, 0]],
      "incoming.low": [[0, 0], ...equalPowerRamp(swapFrom * D, swapTo * D, 0, 1), [D, 1]],
    },
  };
  recipe.incomingEndSec = incomingSourceTime(recipe, D);
  if (plan.usesStems) addStemAutomation(recipe, a, b, plan.clash);
  return recipe;
}

export function planTransition({
  outgoing,
  incoming,
  nowSec,
}: {
  outgoing: TrackMix;
  incoming: TrackMix;
  nowSec: number;
}): TransitionRecipe {
  const a = outgoing.analysis;
  const b = incoming.analysis;
  if (!a || !b) return gapless(outgoing);

  if (!beatmatchable(a, b)) return crossfade(outgoing, nowSec);

  const usesStems = outgoing.hasStems && incoming.hasStems;
  const clash = keysClash(a, b);
  const shorten = clash && !usesStems;
  const mixOut = pickMixOut(a, nowSec, (beat) => blendLength(a, beat, shorten));
  const i = mixOut ? pickMixIn(b, mixOut.n) : null;
  if (!mixOut || i === null) return crossfade(outgoing, nowSec);

  return (
    buildBlend(a, b, { o: mixOut.beat, i, n: mixOut.n, usesStems, clash }) ??
    crossfade(outgoing, nowSec)
  );
}
