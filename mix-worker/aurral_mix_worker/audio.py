import json
import subprocess
from dataclasses import dataclass
from pathlib import Path

import numpy as np

LOSSLESS_CODECS = {"flac", "alac", "wavpack", "ape", "tta"}


@dataclass(frozen=True)
class Probe:
    sample_rate: int
    codec: str

    @property
    def lossless(self) -> bool:
        return self.codec in LOSSLESS_CODECS or self.codec.startswith("pcm_")


def probe(path: Path) -> Probe:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_streams", "-select_streams", "a:0",
            "-of", "json", str(path),
        ],
        check=True, capture_output=True,
    ).stdout
    streams = json.loads(out).get("streams") or []
    if not streams:
        raise RuntimeError("No audio stream")
    stream = streams[0]
    return Probe(sample_rate=int(stream["sample_rate"]), codec=str(stream["codec_name"]))


def decode(path: Path, sample_rate: int) -> np.ndarray:
    """Decode the first audio stream to float32 stereo, shape (N, 2)."""
    raw = subprocess.run(
        [
            "ffmpeg", "-v", "error", "-i", str(path), "-map", "0:a:0", "-ac", "2",
            "-f", "f32le", "-ar", str(sample_rate), "pipe:1",
        ],
        check=True, capture_output=True,
    ).stdout
    samples = np.frombuffer(raw, dtype="<f4")
    if samples.size < 2:
        raise RuntimeError("Decoded no audio")
    return samples[: samples.size // 2 * 2].reshape(-1, 2)
