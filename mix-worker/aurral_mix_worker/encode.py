import subprocess
from pathlib import Path

import numpy as np

_CODEC_ARGS = {
    "aac": ["-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"],
    "flac": ["-c:a", "flac", "-sample_fmt", "s16"],
}
EXTENSIONS = {"aac": "m4a", "flac": "flac"}


def encode_stem(audio: np.ndarray, sample_rate: int, codec: str, out: Path) -> None:
    """Encode float32 stereo (N, 2) to `out` at `sample_rate`."""
    samples = np.ascontiguousarray(audio, dtype="<f4")
    result = subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(sample_rate), "-ac", "2",
            "-i", "pipe:0", *_CODEC_ARGS[codec], str(out),
        ],
        input=samples.tobytes(), capture_output=True,
    )
    if result.returncode != 0:
        raise RuntimeError(f"ffmpeg encode failed: {result.stderr.decode(errors='replace')[:500]}")
