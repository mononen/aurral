import numpy as np

from aurral_mix_worker import features
from aurral_mix_worker.key import (
    CAMELOT_MAJOR, CAMELOT_MINOR, MAJOR_PROFILE, MINOR_PROFILE, key_from_chroma,
)


def perfect_grid(n_bars=40, bpm=120.0):
    period = 60 / bpm
    beats = [round(i * period, 4) for i in range(n_bars * 4)]
    return beats, list(range(0, len(beats), 4))


def test_perfect_grid_confidence():
    beats, downbeats = perfect_grid()
    bpm, confidence = features.grid(beats, downbeats)
    assert bpm == 120.0
    assert confidence == 1.0


def test_jittered_grid_confidence_is_low():
    rng = np.random.default_rng(1)
    beats, downbeats = perfect_grid()
    jittered = [round(t + rng.uniform(-0.1, 0.1) * 0.5, 4) for t in beats]
    _, confidence = features.grid(jittered, downbeats)
    assert confidence < 0.6


def test_regularize_restores_frame_quantized_grid_with_skipped_beats():
    period = 60 / 145
    truth = np.arange(400) * period
    detected = np.round(np.delete(truth, [37, 90, 91, 211, 300]) / 0.02) * 0.02

    beats = features.regularize_beats(detected)
    downbeats = features.snap_downbeats(beats, truth[0::4])
    bpm, confidence = features.grid(list(beats), downbeats)

    assert len(beats) == len(truth)
    assert np.max(np.abs(beats - truth)) < 0.008
    assert abs(bpm - 145) < 0.5
    assert confidence > 0.95


def test_few_beats_gives_no_bpm():
    assert features.grid([0.0, 0.5, 1.0], [0]) == (None, 0.0)


def test_phrases_every_eighth_downbeat():
    assert features.phrases(list(range(0, 400, 4))) == list(range(0, 400, 32))
    assert features.phrases([]) == []


def test_snap_downbeats_drops_misses_and_duplicates():
    beats = np.array([0.0, 0.5, 1.0, 1.5])
    snapped = features.snap_downbeats(beats, np.array([0.01, 0.02, 1.04, 1.25]))
    assert snapped == [0, 2]


def test_key_c_major_and_a_minor():
    assert key_from_chroma(MAJOR_PROFILE)["camelot"] == "8B"
    assert key_from_chroma(np.roll(MINOR_PROFILE, 9))["camelot"] == "8A"
    assert key_from_chroma(np.roll(MAJOR_PROFILE, 7))["camelot"] == "9B"


def test_camelot_tables_are_complete():
    assert len(set(CAMELOT_MAJOR)) == 12 and len(set(CAMELOT_MINOR)) == 12


def test_silent_chroma_has_no_key():
    assert key_from_chroma(np.zeros(12)) is None


def synthetic_curves(hops):
    vocals = [0.9] * hops
    drums = [0.1] * hops
    return {"hopSec": 0.5, "energy": [1.0] * hops, "vocals": vocals, "drums": drums}


def test_candidates_pick_best_phrase_in_each_window():
    beats, downbeats = perfect_grid(n_bars=120)  # 240 s
    duration = beats[-1] + 0.5
    curve = synthetic_curves(int(duration / 0.5) + 1)
    # phrase 2 (beat 64, t=32 s) is instrumental and drum heavy; phrase 12 (beat 384) too
    for lo, hi in ((32, 64), (192, 224)):
        for h in range(int(lo / 0.5), int(hi / 0.5)):
            curve["vocals"][h] = 0.0
            curve["drums"][h] = 1.0
    phrase_beats = features.phrases(downbeats)
    mix_in, mix_out = features.candidates(beats, phrase_beats, curve, duration)
    assert mix_in[0]["beat"] == 64
    assert all(c["timeSec"] <= min(60, 0.4 * duration) for c in mix_in)
    assert mix_out[0]["beat"] == 384
    assert all(c["timeSec"] >= 0.6 * duration and c["beat"] + 32 < len(beats) for c in mix_out)
    assert len(mix_in) <= 4 and len(mix_out) <= 4
    assert [c["score"] for c in mix_out] == sorted((c["score"] for c in mix_out), reverse=True)


def test_candidates_without_phrases():
    mix_in, mix_out = features.candidates([0.0], [], synthetic_curves(4), 2.0)
    assert mix_in == [{"timeSec": 0, "beat": None, "score": 0}]
    assert mix_out == []


def test_curves_normalized_by_original_peak():
    sr = 1000
    t = np.arange(sr * 3)
    loud = np.where(t < sr, 0.5, 0.25).astype(np.float32)
    original = np.stack([loud, loud], axis=1)
    out = features.curves(original, original * 0.5, np.zeros_like(original), sr)
    assert out["hopSec"] == 0.5
    assert out["energy"] == [1.0, 1.0, 0.5, 0.5, 0.5, 0.5]
    assert out["vocals"][0] == 0.5
    assert set(out["drums"]) == {0.0}


MIX_ANALYSIS_KEYS = {
    "version", "analyzerVersion", "source", "sampleRate", "frames", "durationSec", "bpm",
    "gridConfidence", "beats", "downbeats", "key", "phrases", "curves", "mixIn", "mixOut",
}


def test_analysis_json_matches_mix_analysis_shape():
    beats, downbeats = perfect_grid(n_bars=120)
    sr = 44100
    frames = int((beats[-1] + 0.5) * sr)
    curve = synthetic_curves(int(frames / sr / 0.5) + 1)
    source = {"path": "/a.flac", "size": 1, "mtimeMs": None, "lossless": True, "codec": "flac"}
    analysis = features.build_analysis(
        analyzer_version="1.0.0-aac", source=source, sample_rate=sr, frames=frames, beats=beats,
        downbeats=downbeats, key={"camelot": "8B", "confidence": 0.5}, curve=curve,
    )
    assert set(analysis) == MIX_ANALYSIS_KEYS
    assert analysis["version"] == 1
    assert set(analysis["source"]) == {"path", "size", "mtimeMs", "lossless", "codec"}
    assert set(analysis["key"]) == {"camelot", "confidence"}
    assert set(analysis["curves"]) == {"hopSec", "energy", "vocals", "drums"}
    for c in analysis["mixIn"] + analysis["mixOut"]:
        assert set(c) == {"timeSec", "beat", "score"}
    assert analysis["mixOut"] and analysis["phrases"] == downbeats[0::8]
    assert all(b2 > b1 for b1, b2 in zip(analysis["beats"], analysis["beats"][1:]))
