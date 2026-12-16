import logging
import os
import shutil
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import httpx

from . import features
from .api import AurralApi, Job
from .audio import decode, probe
from .beats import BeatTracker
from .encode import EXTENSIONS, encode_stem
from .key import detect_key
from .separate import StemSeparator, VramUnavailable

log = logging.getLogger("aurral_mix_worker")
WORK_DIR = Path("/tmp/mixjob")


def process(api: AurralApi, job: Job, analyzer_version: str, codec: str, separator, tracker) -> tuple[dict, Path, Path]:
    suffix = Path(job.path).suffix or f".{job.format}"
    src = WORK_DIR / f"src{suffix}"
    api.download(job.source_url, src)
    info = probe(src)
    audio = decode(src, info.sample_rate)
    frames = len(audio)
    vocals, drums = separator.separate(audio, info.sample_rate)

    raw_beats, downbeat_times = tracker.track(audio, info.sample_rate)
    beat_times = features.regularize_beats(raw_beats)
    beats = [round(float(t), 4) for t in beat_times]
    downbeats = features.snap_downbeats(beat_times.round(4), downbeat_times)
    curve = features.curves(audio, vocals, drums, info.sample_rate)
    key = detect_key(audio, drums, info.sample_rate)

    source = {
        "path": job.path, "size": job.size, "mtimeMs": job.mtime_ms,
        "lossless": info.lossless, "codec": info.codec,
    }
    analysis = features.build_analysis(
        analyzer_version=analyzer_version, source=source, sample_rate=info.sample_rate,
        frames=frames, beats=beats, downbeats=downbeats, key=key, curve=curve,
    )
    ext = EXTENSIONS[codec]
    vocals_path, drums_path = WORK_DIR / f"vocals.{ext}", WORK_DIR / f"drums.{ext}"
    encode_stem(vocals, info.sample_rate, codec, vocals_path)
    encode_stem(drums, info.sample_rate, codec, drums_path)
    return analysis, vocals_path, drums_path


@dataclass
class RunResult:
    outcome: str = "failed"
    uploaded: int = 0
    failed: int = 0
    source_changed: int = 0


def run_jobs(api: AurralApi, codec: str, batch: int, deadline: float, started: float, result: RunResult) -> int:
    analyzer_version = f"1.1.0-{codec}"

    import torch

    if not torch.cuda.is_available():
        log.error("CUDA unavailable")
        return 1
    free, total = torch.cuda.mem_get_info()
    log.info("VRAM free %.1f GiB of %.1f GiB", free / 2**30, total / 2**30)

    separator = StemSeparator("cuda")
    tracker = BeatTracker("cuda")
    seen: set[int] = set()
    while time.monotonic() - started < deadline:
        jobs = [j for j in api.jobs(analyzer_version, batch) if j.media_file_id not in seen]
        if not jobs:
            log.info("No jobs left")
            result.outcome = "completed"
            return 0
        for job in jobs:
            if time.monotonic() - started >= deadline:
                result.outcome = "deadline"
                return 0
            seen.add(job.media_file_id)
            shutil.rmtree(WORK_DIR, ignore_errors=True)
            WORK_DIR.mkdir(parents=True)
            try:
                analysis, vocals, drums = process(api, job, analyzer_version, codec, separator, tracker)
                if api.upload(job.media_file_id, analysis, codec, vocals, drums):
                    log.info("Uploaded %s", job.media_file_id)
                    result.uploaded += 1
                else:
                    log.info("source changed for %s", job.media_file_id)
                    result.source_changed += 1
            except VramUnavailable:
                log.error("VRAM unavailable, stopping run")
                result.outcome = "vram_unavailable"
                return 0
            except Exception as error:
                log.exception("Job %s failed", job.media_file_id)
                result.failed += 1
                api.fail(job.media_file_id, analyzer_version, f"{type(error).__name__}: {error}")
    result.outcome = "deadline"
    return 0


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    started = time.monotonic()
    base_url = os.environ["AURRAL_URL"].rstrip("/")
    api_key = os.environ["AURRAL_API_KEY"]
    codec = os.environ.get("MIX_STEM_CODEC", "aac")
    if codec not in EXTENSIONS:
        log.error("MIX_STEM_CODEC must be aac or flac, got %s", codec)
        return 1
    batch = int(os.environ.get("MIX_BATCH_SIZE", "20"))
    deadline = float(os.environ.get("MIX_WORKER_DEADLINE_SECONDS", "16200"))

    api = AurralApi(base_url, api_key)
    # Aurral exports the run history as metrics. A report it can't take must not stop the run.
    run_id = None
    try:
        run_id = api.start_run()
    except httpx.HTTPError:
        log.exception("Couldn't report the run start to Aurral")
    result = RunResult()
    try:
        return run_jobs(api, codec, batch, deadline, started, result)
    finally:
        if run_id is not None:
            try:
                api.finish_run(run_id, result.outcome, result.uploaded, result.failed, result.source_changed)
            except httpx.HTTPError:
                log.exception("Couldn't report the run result to Aurral")
        api.close()
        shutil.rmtree(WORK_DIR, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
