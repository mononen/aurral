import math

import numpy as np

HOP_SEC = 0.5
DOWNBEAT_TOLERANCE_SEC = 0.07
MIN_BEATS_FOR_BPM = 16
PHRASE_BARS = 8
WINDOW_BEATS = 64
OUT_MARGIN_BEATS = 32
TOP_CANDIDATES = 4


def snap_downbeats(beats: np.ndarray, downbeat_times: np.ndarray) -> list[int]:
    """Index of the nearest beat within tolerance for each downbeat; drops misses and duplicates."""
    if len(beats) == 0:
        return []
    found: set[int] = set()
    for t in downbeat_times:
        i = int(np.searchsorted(beats, t))
        near = [j for j in (i - 1, i) if 0 <= j < len(beats)]
        j = min(near, key=lambda k: abs(beats[k] - t))
        if abs(beats[j] - t) <= DOWNBEAT_TOLERANCE_SEC:
            found.add(j)
    return sorted(found)


def grid(beats: list[float], downbeats: list[int]) -> tuple[float | None, float]:
    """Returns (bpm, gridConfidence)."""
    if len(beats) < MIN_BEATS_FOR_BPM:
        return None, 0.0
    ibi = np.diff(np.asarray(beats, dtype=np.float64))
    med = float(np.median(ibi))
    if med <= 0:
        return None, 0.0
    a = float(np.mean(np.abs(ibi / med - 1) <= 0.04))
    if len(downbeats) < 2:
        b = 0.0
    else:
        b = float(np.mean(np.diff(np.asarray(downbeats)) == 4))
    return round(60 / med, 2), round(a * b, 3)


def phrases(downbeats: list[int]) -> list[int]:
    return downbeats[0::PHRASE_BARS]


def _rms(x: np.ndarray, hop: int) -> np.ndarray:
    hops = math.ceil(len(x) / hop)
    padded = np.zeros(hops * hop, dtype=np.float64)
    padded[: len(x)] = x
    return np.sqrt((padded.reshape(hops, hop) ** 2).mean(axis=1))


def curves(original: np.ndarray, vocals: np.ndarray, drums: np.ndarray, sample_rate: int) -> dict:
    """Stereo (N, 2) inputs -> RMS per 0.5 s hop, normalized by the original's peak RMS."""
    hop = round(HOP_SEC * sample_rate)
    mono = [s.mean(axis=1).astype(np.float64) for s in (original, vocals, drums)]
    energy, voc, drm = (_rms(s, hop) for s in mono)
    peak = float(energy.max()) if len(energy) else 0.0
    scale = 1 / peak if peak > 0 else 0.0
    out = {}
    for name, series in (("energy", energy), ("vocals", voc), ("drums", drm)):
        out[name] = [round(float(v), 3) for v in np.clip(series * scale, 0, 1)]
    return {"hopSec": HOP_SEC, **out}


def _mean_over(series: list[float], t0: float, t1: float) -> float:
    if not series:
        return 0.0
    lo = min(int(t0 / HOP_SEC), len(series) - 1)
    hi = min(max(lo + 1, math.ceil(t1 / HOP_SEC)), len(series))
    return float(np.mean(series[lo:hi]))


def candidates(
    beats: list[float], phrase_beats: list[int], curve: dict, duration: float
) -> tuple[list[dict], list[dict]]:
    """Returns (mixIn, mixOut), each the top 4 phrases by score."""
    if not phrase_beats:
        return [{"timeSec": 0, "beat": None, "score": 0}], []

    def score(p: int) -> float:
        end = beats[min(p + WINDOW_BEATS, len(beats) - 1)]
        v = _mean_over(curve["vocals"], beats[p], end)
        d = _mean_over(curve["drums"], beats[p], end)
        return 0.6 * (1 - v) + 0.4 * d

    def top(ps: list[int]) -> list[dict]:
        ranked = sorted(ps, key=lambda p: (-score(p), p))[:TOP_CANDIDATES]
        return [
            {"timeSec": round(beats[p], 4), "beat": p, "score": round(score(p), 4)} for p in ranked
        ]

    mix_out = [p for p in phrase_beats if beats[p] >= 0.6 * duration and p + OUT_MARGIN_BEATS < len(beats)]
    mix_in = [p for p in phrase_beats if beats[p] <= min(60, 0.4 * duration)]
    return top(mix_in), top(mix_out)


def build_analysis(
    *,
    analyzer_version: str,
    source: dict,
    sample_rate: int,
    frames: int,
    beats: list[float],
    downbeats: list[int],
    key: dict | None,
    curve: dict,
) -> dict:
    duration = frames / sample_rate
    bpm, confidence = grid(beats, downbeats)
    phrase_beats = phrases(downbeats)
    mix_in, mix_out = candidates(beats, phrase_beats, curve, duration)
    return {
        "version": 1,
        "analyzerVersion": analyzer_version,
        "source": source,
        "sampleRate": sample_rate,
        "frames": frames,
        "durationSec": round(duration, 4),
        "bpm": bpm,
        "gridConfidence": confidence,
        "beats": beats,
        "downbeats": downbeats,
        "key": key,
        "phrases": phrase_beats,
        "curves": curve,
        "mixIn": mix_in,
        "mixOut": mix_out,
    }
