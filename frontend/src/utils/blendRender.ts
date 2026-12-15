import SignalsmithStretch from "signalsmith-stretch";
import {
  incomingSourceTime,
  valueAt,
  wallTimeForSource,
  type AutomationParam,
  type TransitionRecipe,
} from "../../../lib/automix/automation.ts";
import { buildAuthenticatedApiUrl } from "./api/core.ts";
import {
  decodeStemWindow,
  fetchMixInfo,
  losslessSrc,
  SPLICE_SEC,
  type MixTrackRef,
} from "./blendAssets.ts";

export type DeckAudio = {
  buffer: AudioBuffer;
  vocals?: AudioBuffer;
  drums?: AudioBuffer;
  /** Source second at which the stem buffers start. */
  stemsFrom?: number;
};

type Channels = Float32Array<ArrayBuffer>[];

type DeckChannels = {
  orig: Channels;
  vocals?: Channels;
  drums?: Channels;
  stemsFromFrame: number;
};

type LayerGains = {
  rest: (sourceSec: number) => number;
  vocals: (sourceSec: number) => number;
  drums: (sourceSec: number) => number;
};

/** Seconds of B rendered before the overlap so the stretcher is warm when it starts. */
const PRE = 1.0;
const TAIL = 0.5;
const SPLIT_HZ = 145;

const channelsOf = (buffer: AudioBuffer): Channels => [
  buffer.getChannelData(0),
  buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1)),
];

const layerFrame = (
  deck: DeckChannels,
  channel: number,
  frame: number,
  rest: number,
  vocalGain: number,
  drumGain: number,
) => {
  const stemFrame = frame - deck.stemsFromFrame;
  return (
    (deck.orig[channel]?.[frame] ?? 0) * rest +
    (deck.vocals?.[channel]?.[stemFrame] ?? 0) * vocalGain +
    (deck.drums?.[channel]?.[stemFrame] ?? 0) * drumGain
  );
};

/**
 * Mixes the original and stem layers of one deck in source time:
 * orig*rest + vocals*(vocals − rest) + drums*(drums − rest). Frames outside a buffer are silent.
 */
export function mixLayers(
  deck: DeckChannels,
  sampleRate: number,
  startFrame: number,
  frames: number,
  gains: LayerGains,
): Channels {
  const out: Channels = [new Float32Array(frames), new Float32Array(frames)];
  for (let i = 0; i < frames; i++) {
    const frame = startFrame + i;
    const sourceSec = frame / sampleRate;
    const rest = gains.rest(sourceSec);
    const vocalGain = deck.vocals ? gains.vocals(sourceSec) - rest : 0;
    const drumGain = deck.drums ? gains.drums(sourceSec) - rest : 0;
    for (const [channel, target] of out.entries()) {
      target[i] = layerFrame(deck, channel, frame, rest, vocalGain, drumGain);
    }
  }
  return out;
}

/**
 * Splits each channel at 145 Hz (one-pole low-pass, high = x − low), scales the bands by
 * gain(t) and low(t), and adds the result to `out`. t is wall time from the first output frame.
 */
export function addBands(
  out: Channels,
  input: Channels,
  sampleRate: number,
  gain: (wallSec: number) => number,
  low: (wallSec: number) => number,
  level: number,
) {
  const alpha = 1 - Math.exp((-2 * Math.PI * SPLIT_HZ) / sampleRate);
  for (let c = 0; c < 2; c++) {
    const target = out[c];
    const x = input[c];
    if (!target || !x) continue;
    let state = 0;
    for (let i = 0; i < target.length; i++) {
      const t = i / sampleRate;
      const sample = x[i] ?? 0;
      state += alpha * (sample - state);
      target[i] = (target[i] ?? 0) + level * ((sample - state) * gain(t) + state * low(t));
    }
  }
}

const automation = (recipe: TransitionRecipe, name: AutomationParam) => (t: number) =>
  valueAt(recipe.automation[name], t);

function stemChannels(deck: DeckAudio, sampleRate: number): DeckChannels {
  return {
    orig: channelsOf(deck.buffer),
    vocals: deck.vocals && channelsOf(deck.vocals),
    drums: deck.drums && channelsOf(deck.drums),
    stemsFromFrame: Math.round((deck.stemsFrom ?? 0) * sampleRate),
  };
}

function covers(buffer: AudioBuffer, fromSec: number, toSec: number, offsetSec = 0) {
  return (
    fromSec - offsetSec >= -1 / buffer.sampleRate &&
    toSec - offsetSec <= buffer.duration + 1 / buffer.sampleRate
  );
}

const stemsCover = (deck: DeckAudio, fromSec: number, toSec: number) =>
  [deck.vocals, deck.drums].every(
    (stem) => !stem || covers(stem, fromSec, toSec, deck.stemsFrom ?? 0),
  );

let workletUrl: string | undefined;

/** The library builds a fresh blob URL per context unless moduleUrl is set, so capture the first one. */
async function createStretch(offline: OfflineAudioContext) {
  if (SignalsmithStretch.moduleUrl) return SignalsmithStretch(offline);
  const create = URL.createObjectURL;
  URL.createObjectURL = (source) => {
    const url = create.call(URL, source);
    if (source instanceof Blob && source.type === "text/javascript") workletUrl ??= url;
    return url;
  };
  try {
    return await SignalsmithStretch(offline);
  } finally {
    URL.createObjectURL = create;
    SignalsmithStretch.moduleUrl = workletUrl;
  }
}

/**
 * Stretches `input` (source time starting at `sourceStartSec`) along the recipe's rate steps and
 * returns `frames` of output that starts at the overlap.
 */
async function stretchLayers(
  input: Channels,
  sampleRate: number,
  sourceStartSec: number,
  recipe: TransitionRecipe,
  frames: number,
) {
  const offline = new OfflineAudioContext(2, Math.ceil(PRE * sampleRate) + frames, sampleRate);
  const node = await createStretch(offline);
  node.connect(offline.destination);
  await node.addBuffers(input);
  const [first, ...later] = recipe.rateSteps;
  await node.schedule({ output: 0, input: 0, rate: first?.[1] ?? 1, active: true });
  // The node drops every segment at or after a new one's outputTime, so later steps are added
  // while the context is suspended at the step's own time.
  for (const [wall, rate] of later) {
    const at = Math.max(1, Math.round(((PRE + wall) * sampleRate) / 128)) * 128;
    void offline.suspend(at / sampleRate).then(async () => {
      await node.schedule({
        output: PRE + wall,
        input: incomingSourceTime(recipe, wall) - sourceStartSec,
        rate,
      });
      await offline.resume();
    });
  }
  const rendered = await offline.startRendering();
  const start = Math.round(PRE * sampleRate);
  return channelsOf(rendered).map((channel) => channel.slice(start, start + frames));
}

function windowsFit(a: DeckAudio, b: DeckAudio, recipe: TransitionRecipe) {
  return (
    covers(a.buffer, recipe.outgoingStartSec, recipe.outgoingEndSec) &&
    covers(b.buffer, recipe.incomingStartSec, recipe.incomingEndSec) &&
    stemsCover(a, recipe.outgoingStartSec, recipe.outgoingEndSec) &&
    stemsCover(b, recipe.incomingStartSec, recipe.incomingEndSec)
  );
}

function outgoingLayers(a: DeckAudio, recipe: TransitionRecipe, rate: number, frames: number) {
  const start = recipe.outgoingStartSec;
  const at = (name: AutomationParam) => (s: number) => valueAt(recipe.automation[name], s - start);
  return mixLayers(stemChannels(a, rate), rate, Math.round(start * rate), frames, {
    rest: at("outgoing.rest"),
    vocals: at("outgoing.vocals"),
    drums: at("outgoing.drums"),
  });
}

async function incomingLayers(
  b: DeckAudio,
  recipe: TransitionRecipe,
  rate: number,
  frames: number,
) {
  const stretched = recipe.rateSteps.some(([, step]) => step !== 1);
  const firstRate = recipe.rateSteps[0]?.[1] ?? 1;
  const start = recipe.incomingStartSec - (stretched ? firstRate * PRE : 0);
  const end = recipe.incomingEndSec + TAIL;
  const at = (name: AutomationParam) => (s: number) =>
    valueAt(recipe.automation[name], wallTimeForSource(recipe, s));
  const layers = mixLayers(
    stemChannels(b, rate),
    rate,
    Math.round(start * rate),
    Math.ceil((end - start) * rate),
    { rest: at("incoming.rest"), vocals: at("incoming.vocals"), drums: at("incoming.drums") },
  );
  return stretched ? stretchLayers(layers, rate, start, recipe, frames) : layers;
}

export async function renderTransition(
  context: BaseAudioContext,
  a: DeckAudio,
  b: DeckAudio,
  recipe: TransitionRecipe,
  gainA: number,
  gainB: number,
): Promise<AudioBuffer | null> {
  const rate = context.sampleRate;
  const overlap = Math.round(recipe.durationSec * rate);
  const splice = Math.round(SPLICE_SEC * rate);
  const frames = overlap + splice;
  if (overlap <= 0 || a.buffer.sampleRate !== rate || b.buffer.sampleRate !== rate) return null;
  if (!windowsFit(a, b, recipe)) return null;

  const out: Channels = [new Float32Array(frames), new Float32Array(frames)];
  addBands(
    out,
    outgoingLayers(a, recipe, rate, frames),
    rate,
    automation(recipe, "outgoing.gain"),
    automation(recipe, "outgoing.low"),
    gainA,
  );
  addBands(
    out,
    await incomingLayers(b, recipe, rate, frames),
    rate,
    automation(recipe, "incoming.gain"),
    automation(recipe, "incoming.low"),
    gainB,
  );

  // The original B deck fades in over the same last SPLICE_SEC, so the join has no step.
  for (const samples of out) {
    for (let i = 0; i < splice; i++)
      samples[overlap + i] = (samples[overlap + i] ?? 0) * (1 - (i + 1) / splice);
  }
  const mix = context.createBuffer(2, frames, rate);
  for (const [channel, samples] of out.entries()) mix.copyToChannel(samples, channel);
  return mix;
}

async function clickError(rateSteps: TransitionRecipe["rateSteps"]) {
  const sampleRate = 48000;
  const length = 30 * sampleRate;
  const click = new Float32Array(length);
  for (let beat = 0; beat * 0.5 * sampleRate < length - 480; beat++) {
    const at = Math.round(beat * 0.5 * sampleRate);
    for (let i = 0; i < 240; i++) {
      click[at + i] = Math.sin((2 * Math.PI * 1000 * i) / sampleRate) * (1 - i / 240);
    }
  }
  const startSec = 2;
  const durationSec = 10;
  const recipe: TransitionRecipe = {
    kind: "blend",
    outgoingStartSec: 0,
    outgoingEndSec: durationSec,
    incomingStartSec: startSec,
    incomingEndSec: 0,
    durationSec,
    switchAtSec: durationSec / 2,
    rateSteps,
    usesStems: false,
    automation: {},
  };
  recipe.incomingEndSec = incomingSourceTime(recipe, durationSec);
  const sourceStart = startSec - (rateSteps[0]?.[1] ?? 1) * PRE;
  const input = mixLayers(
    { orig: [click, click], stemsFromFrame: 0 },
    sampleRate,
    Math.round(sourceStart * sampleRate),
    Math.ceil((recipe.incomingEndSec + TAIL - sourceStart) * sampleRate),
    { rest: () => 1, vocals: () => 1, drums: () => 1 },
  );
  const [output] = await stretchLayers(
    input,
    sampleRate,
    sourceStart,
    recipe,
    Math.round(durationSec * sampleRate),
  );
  if (!output) throw new Error("Stretch produced no output");
  let maxErrorMs = 0;
  for (let beat = 0; ; beat++) {
    const expected = wallTimeForSource(recipe, beat * 0.5);
    if (expected > durationSec - 0.4) break;
    if (expected < 0.4) continue;
    let energy = 0;
    let moment = 0;
    const from = Math.floor((expected - 0.15) * sampleRate);
    const to = Math.ceil((expected + 0.15) * sampleRate);
    for (let i = from; i < to; i++) {
      const power = (output[i] ?? 0) ** 2;
      energy += power;
      moment += power * i;
    }
    // A decaying 5 ms click has its energy centroid about 1.2 ms after the onset.
    const onset = energy > 0 ? moment / energy / sampleRate - 0.0012 : Number.POSITIVE_INFINITY;
    maxErrorMs = Math.max(maxErrorMs, Math.abs(onset - expected) * 1000);
  }
  return maxErrorMs;
}

/**
 * Renders a 120 BPM click at a constant 1.05 and along the planner's rate ramp (1.05 down to 1.0
 * over the last quarter), and reports how far the onsets land from the exact source integral.
 */
export async function selfTestStretch() {
  const ramp: TransitionRecipe["rateSteps"] = [[0, 1.05]];
  for (let k = 0; k < 16; k++)
    ramp.push([7.5 + (2.5 * k) / 16, 1.05 + (1 - 1.05) * ((k + 0.5) / 16)]);
  const constant = await clickError([[0, 1.05]]);
  const stepped = await clickError(ramp);
  return { maxErrorMs: Math.max(constant, stepped), constantMs: constant, steppedMs: stepped };
}

/**
 * Decodes a track's original and stems, takes a 10 s window at 40 % and returns the lag (in
 * frames) at which original best matches vocals + drums, searched over ±4096 frames.
 */
export async function probeStemAlignment(ref: MixTrackRef) {
  const info = await fetchMixInfo(ref);
  if (!info?.stems || !info.analysis) throw new Error("Track has no stems");
  const signal = new AbortController().signal;
  const context = new OfflineAudioContext(2, 1, 44100);
  const duration = info.analysis.durationSec;
  const from = duration * 0.4;
  const to = from + 10;
  const stream = `/library/stream/${encodeURIComponent(ref.albumId)}/${encodeURIComponent(ref.trackId)}`;
  const original = await fetch(
    info.analysis.source.lossless
      ? buildAuthenticatedApiUrl(stream)
      : losslessSrc(buildAuthenticatedApiUrl(stream)),
    { signal },
  );
  if (!original.ok) throw new Error(`Original request failed (${original.status})`);
  const full = await context.decodeAudioData(await original.arrayBuffer());
  const [vocals, drums] = await Promise.all([
    decodeStemWindow(context, info.stems.vocalsUrl, from, to, signal),
    decodeStemWindow(context, info.stems.drumsUrl, from, to, signal),
  ]);
  const rate = full.sampleRate;
  const maxLag = 4096;
  const origin = Math.round(from * rate);
  const frames = Math.round(10 * rate) - 2 * maxLag;
  const mono = (buffer: AudioBuffer, startFrame: number, count: number) => {
    const [left, right] = channelsOf(buffer);
    const result = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      result[i] = ((left?.[startFrame + i] ?? 0) + (right?.[startFrame + i] ?? 0)) / 2;
    }
    return result;
  };
  const reference = mono(full, origin + maxLag, frames);
  const stemStart = (stem: { buffer: AudioBuffer; from: number }) =>
    origin - Math.round(stem.from * stem.buffer.sampleRate);
  const vocalMono = mono(vocals.buffer, stemStart(vocals), frames + 2 * maxLag);
  const drumMono = mono(drums.buffer, stemStart(drums), frames + 2 * maxLag);
  const sum = vocalMono.map((value, i) => value + (drumMono[i] ?? 0));
  let best = { lagFrames: 0, peak: Number.NEGATIVE_INFINITY };
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let dot = 0;
    for (let i = 0; i < frames; i += 4) dot += (reference[i] ?? 0) * (sum[i + maxLag + lag] ?? 0);
    if (dot > best.peak) best = { lagFrames: lag, peak: dot };
  }
  return best;
}

if (import.meta.env.DEV && typeof window !== "undefined") {
  Object.assign(window, { __AURRAL_BLEND_SELFTEST__: { selfTestStretch, probeStemAlignment } });
}
