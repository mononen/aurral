import numpy as np
import soxr

KEY_SAMPLE_RATE = 22050

MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

# Indexed by tonic pitch class, C = 0.
CAMELOT_MAJOR = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"]
CAMELOT_MINOR = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"]


def key_from_chroma(chroma: np.ndarray) -> dict | None:
    chroma = np.asarray(chroma, dtype=np.float64)
    if chroma.sum() < 1e-6 or np.std(chroma) < 1e-12:
        return None
    scored: list[tuple[float, str]] = []
    for profile, names in ((MAJOR_PROFILE, CAMELOT_MAJOR), (MINOR_PROFILE, CAMELOT_MINOR)):
        for tonic in range(12):
            r = np.corrcoef(chroma, np.roll(profile, tonic))[0, 1]
            scored.append((float(r), names[tonic]))
    scored.sort(key=lambda s: s[0], reverse=True)
    best, second = scored[0][0], scored[1][0]
    if not np.isfinite(best) or best == 0:
        return None
    confidence = float(np.clip((best - second) / abs(best), 0.0, 1.0))
    return {"camelot": scored[0][1], "confidence": round(confidence, 3)}


def detect_key(original: np.ndarray, drums: np.ndarray, sample_rate: int) -> dict | None:
    """Key of the harmonic signal mono(original - drums); inputs are (N, 2)."""
    import librosa

    harmonic = (original - drums).mean(axis=1)
    if sample_rate != KEY_SAMPLE_RATE:
        harmonic = soxr.resample(harmonic, sample_rate, KEY_SAMPLE_RATE, quality="HQ")
    harmonic = np.ascontiguousarray(harmonic, dtype=np.float32)
    chroma = librosa.feature.chroma_cqt(y=harmonic, sr=KEY_SAMPLE_RATE).mean(axis=1)
    return key_from_chroma(chroma)
