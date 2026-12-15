import numpy as np


class BeatTracker:
    def __init__(self, device: str = "cuda") -> None:
        from beat_this.inference import Audio2Beats

        self._model = Audio2Beats(checkpoint_path="final0", device=device, dbn=False)

    def track(self, audio: np.ndarray, sample_rate: int) -> tuple[np.ndarray, np.ndarray]:
        """Returns (beat times, downbeat times) in seconds for stereo (N, 2) audio."""
        mono = np.ascontiguousarray(audio.mean(axis=1), dtype=np.float32)
        beats, downbeats = self._model(mono, sample_rate)
        return np.asarray(beats, dtype=np.float64), np.asarray(downbeats, dtype=np.float64)
