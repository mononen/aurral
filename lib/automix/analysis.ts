// Pocket vendors this folder (scripts/sync-automix.mjs). Import only from lib/automix/.

export const MIX_ANALYZER_VERSION_PATTERN = /^\d+\.\d+\.\d+-(aac|flac)$/;

export type MixCandidate = { timeSec: number; beat: number | null; score: number };

export type MixCurves = { hopSec: number; energy: number[]; vocals: number[]; drums: number[] };

export type MixAnalysis = {
  version: 1;
  analyzerVersion: string;
  source: { path: string; size: number; mtimeMs: number | null; lossless: boolean; codec: string };
  sampleRate: number;
  frames: number;
  durationSec: number;
  bpm: number | null;
  gridConfidence: number;
  beats: number[];
  downbeats: number[];
  key: { camelot: string; confidence: number } | null;
  phrases: number[];
  curves: MixCurves | null;
  mixIn: MixCandidate[];
  mixOut: MixCandidate[];
};

const CAMELOT_PATTERN = /^(?:[1-9]|1[0-2])[AB]$/;

type Fields = { [key: string]: unknown };

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNumberArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every(isNumber);

const isIndexArray = (value: unknown, length: number): value is number[] =>
  isNumberArray(value) &&
  value.every((index) => Number.isInteger(index) && index >= 0 && index < length);

function parseSource(value: unknown): MixAnalysis["source"] | null {
  if (!isFields(value)) return null;
  const { path, size, mtimeMs, lossless, codec } = value;
  if (typeof path !== "string" || !isNumber(size) || typeof lossless !== "boolean") return null;
  if (typeof codec !== "string" || (mtimeMs !== null && !isNumber(mtimeMs))) return null;
  return { path, size, mtimeMs, lossless, codec };
}

function parseKey(value: unknown): MixAnalysis["key"] | undefined {
  if (value === null) return null;
  if (!isFields(value)) return undefined;
  const { camelot, confidence } = value;
  if (typeof camelot !== "string" || !CAMELOT_PATTERN.test(camelot) || !isNumber(confidence))
    return undefined;
  return { camelot, confidence };
}

function parseCurves(value: unknown): MixCurves | null | undefined {
  if (value === null) return null;
  if (!isFields(value)) return undefined;
  const { hopSec, energy, vocals, drums } = value;
  if (!isNumber(hopSec) || hopSec <= 0) return undefined;
  if (!isNumberArray(energy) || !isNumberArray(vocals) || !isNumberArray(drums)) return undefined;
  return { hopSec, energy, vocals, drums };
}

function parseCandidates(value: unknown, beatCount: number): MixCandidate[] | null {
  if (!Array.isArray(value)) return null;
  const candidates: MixCandidate[] = [];
  for (const item of value) {
    if (!isFields(item)) return null;
    const { timeSec, beat, score } = item;
    if (!isNumber(timeSec) || !isNumber(score)) return null;
    if (
      beat !== null &&
      !(Number.isInteger(beat) && isNumber(beat) && beat >= 0 && beat < beatCount)
    )
      return null;
    candidates.push({ timeSec, beat, score });
  }
  return candidates;
}

type MixHeader = Pick<
  MixAnalysis,
  "analyzerVersion" | "sampleRate" | "frames" | "durationSec" | "bpm" | "gridConfidence"
>;

function parseHeader(value: Fields): MixHeader | null {
  const { analyzerVersion, sampleRate, frames, durationSec, bpm, gridConfidence } = value;
  if (typeof analyzerVersion !== "string" || !MIX_ANALYZER_VERSION_PATTERN.test(analyzerVersion))
    return null;
  if (!isNumber(sampleRate) || !isNumber(frames) || !isNumber(durationSec)) return null;
  if ((bpm !== null && !isNumber(bpm)) || !isNumber(gridConfidence)) return null;
  return { analyzerVersion, sampleRate, frames, durationSec, bpm, gridConfidence };
}

function parseGrid(value: Fields): Pick<MixAnalysis, "beats" | "downbeats" | "phrases"> | null {
  const { beats, downbeats, phrases } = value;
  if (!isNumberArray(beats)) return null;
  let previous = -Infinity;
  for (const time of beats) {
    if (time <= previous) return null;
    previous = time;
  }
  if (!isIndexArray(downbeats, beats.length) || !isIndexArray(phrases, beats.length)) return null;
  return { beats, downbeats, phrases };
}

export function parseMixAnalysis(value: unknown): MixAnalysis | null {
  if (!isFields(value) || value.version !== 1) return null;
  const header = parseHeader(value);
  const grid = parseGrid(value);
  if (!header || !grid) return null;
  const source = parseSource(value.source);
  const key = parseKey(value.key);
  const curves = parseCurves(value.curves);
  const mixIn = parseCandidates(value.mixIn, grid.beats.length);
  const mixOut = parseCandidates(value.mixOut, grid.beats.length);
  if (!source || key === undefined || curves === undefined || !mixIn || !mixOut) return null;
  return { version: 1, ...header, source, ...grid, key, curves, mixIn, mixOut };
}
