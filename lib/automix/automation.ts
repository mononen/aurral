// Pocket vendors this folder (scripts/sync-automix.mjs). Import only from lib/automix/.

export type AutomationParam =
  | "outgoing.gain"
  | "incoming.gain"
  | "outgoing.low"
  | "incoming.low"
  | "outgoing.vocals"
  | "incoming.vocals"
  | "outgoing.drums"
  | "incoming.drums"
  | "outgoing.rest"
  | "incoming.rest";

/** [wallSecFromStart, linear gain 0..1], ascending in time. */
export type Points = Array<[number, number]>;

export type TransitionRecipe = {
  kind: "blend" | "crossfade" | "gapless";
  /** Outgoing source time at overlap start / end (outgoing always plays at rate 1). */
  outgoingStartSec: number;
  outgoingEndSec: number;
  /** Incoming source time at overlap start / at overlap end (= where playback resumes). */
  incomingStartSec: number;
  incomingEndSec: number;
  durationSec: number;
  /** Wall time at which the current track flips to the incoming one. */
  switchAtSec: number;
  /** Piecewise-constant incoming rate: [wallSec, rate]; first entry starts at 0. */
  rateSteps: Array<[number, number]>;
  usesStems: boolean;
  /** Missing param = constant 1. */
  automation: Partial<Record<AutomationParam, Points>>;
};

export function valueAt(points: Points | undefined, t: number): number {
  const first = points?.[0];
  const last = points?.at(-1);
  if (!points || !first || !last) return 1;
  if (t <= first[0]) return first[1];
  if (t >= last[0]) return last[1];
  let [t0, v0] = first;
  for (const [t1, v1] of points) {
    if (t1 > t) return t1 === t0 ? v1 : v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
    [t0, v0] = [t1, v1];
  }
  return last[1];
}

const RAMP_POINTS = 9;

/** Equal-power ramp: fading down follows cos, fading up follows sin. */
export function equalPowerRamp(t0: number, t1: number, from: number, to: number): Points {
  const points: Points = [];
  for (let k = 0; k < RAMP_POINTS; k++) {
    const u = k / (RAMP_POINTS - 1);
    const angle = (u * Math.PI) / 2;
    const weight = to >= from ? Math.sin(angle) : 1 - Math.cos(angle);
    points.push([t0 + (t1 - t0) * u, from + (to - from) * weight]);
  }
  return points;
}

export function incomingSourceTime(recipe: TransitionRecipe, t: number): number {
  const steps = recipe.rateSteps;
  let source = recipe.incomingStartSec;
  for (const [k, [from, rate]] of steps.entries()) {
    if (t <= from) break;
    source += rate * (Math.min(t, steps[k + 1]?.[0] ?? Infinity) - from);
  }
  return source;
}

export function wallTimeForSource(recipe: TransitionRecipe, s: number): number {
  const steps = recipe.rateSteps;
  let source = recipe.incomingStartSec;
  for (const [k, [from, rate]] of steps.entries()) {
    const end = source + rate * ((steps[k + 1]?.[0] ?? Infinity) - from);
    if (s <= end) return from + (s - source) / rate;
    source = end;
  }
  return 0;
}

/** Piecewise-linear a − b over the union of both breakpoint sets. */
export function difference(a: Points, b: Points): Points {
  const times = [...new Set([...a.map(([t]) => t), ...b.map(([t]) => t)])].sort((x, y) => x - y);
  return times.map((t) => [t, valueAt(a, t) - valueAt(b, t)]);
}
