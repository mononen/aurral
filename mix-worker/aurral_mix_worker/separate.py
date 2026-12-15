import logging

import numpy as np
import soxr

log = logging.getLogger("aurral_mix_worker")


class VramUnavailable(Exception):
    pass


def fit_frames(audio: np.ndarray, frames: int) -> np.ndarray:
    """Trim or zero-pad (N, 2) audio to exactly `frames`."""
    if len(audio) >= frames:
        return audio[:frames]
    return np.pad(audio, ((0, frames - len(audio)), (0, 0)))


class StemSeparator:
    def __init__(self, device: str = "cuda") -> None:
        import demucs.api

        self._separator = demucs.api.Separator(model="htdemucs", device=device)

    def separate(self, audio: np.ndarray, sample_rate: int) -> tuple[np.ndarray, np.ndarray]:
        """Returns (vocals, drums) as float32 (N, 2) at `sample_rate`."""
        import torch

        frames = len(audio)
        tensor = torch.from_numpy(np.ascontiguousarray(audio.T))
        try:
            stems = self._run(tensor, sample_rate)
        except torch.cuda.OutOfMemoryError:
            torch.cuda.empty_cache()
            self._separator.update_parameter(segment=4)
            try:
                stems = self._run(tensor, sample_rate)
            except torch.cuda.OutOfMemoryError as error:
                raise VramUnavailable from error
        return tuple(self._back(stems[name], sample_rate, frames) for name in ("vocals", "drums"))

    def _run(self, tensor, sample_rate: int) -> dict:
        _, stems = self._separator.separate_tensor(tensor, sample_rate)
        return stems

    def _back(self, stem, sample_rate: int, frames: int) -> np.ndarray:
        out = stem.detach().cpu().numpy().T
        model_rate = int(self._separator.samplerate)
        if model_rate != sample_rate:
            out = soxr.resample(out, model_rate, sample_rate, quality="VHQ")
        return fit_frames(np.ascontiguousarray(out, dtype=np.float32), frames)
