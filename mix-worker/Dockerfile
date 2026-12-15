FROM python:3.12-slim-bookworm

COPY --from=mwader/static-ffmpeg:9.1 /ffmpeg /ffprobe /usr/local/bin/
COPY --from=ghcr.io/astral-sh/uv:0.13.6 /uv /usr/local/bin/uv

ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_LINK_MODE=copy \
    UV_NO_CACHE=1 \
    UV_PYTHON_DOWNLOADS=never \
    PATH=/opt/venv/bin:$PATH \
    TORCH_HOME=/models/torch \
    HF_HOME=/models/hf

WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --extra gpu --no-dev --no-install-project

COPY aurral_mix_worker ./aurral_mix_worker
RUN uv sync --frozen --extra gpu --no-dev

# Bake model weights so the runtime needs no network.
RUN python -c "import demucs.api; demucs.api.Separator(model='htdemucs', device='cpu')" \
 && python -c "from beat_this.inference import Audio2Beats; Audio2Beats(checkpoint_path='final0', device='cpu', dbn=False)" \
 && chmod -R a+rX /models

# Root filesystem is read-only at runtime: mount a writable emptyDir at /tmp.
ENV HF_HUB_OFFLINE=1 \
    HOME=/tmp \
    NUMBA_CACHE_DIR=/tmp/numba \
    PYTHONUNBUFFERED=1

USER 568:568
ENTRYPOINT ["python", "-m", "aurral_mix_worker"]
