import json
from dataclasses import dataclass
from pathlib import Path

import httpx


@dataclass(frozen=True)
class Job:
    media_file_id: int
    path: str
    size: int
    mtime_ms: int | None
    format: str
    source_url: str


class AurralApi:
    def __init__(self, base_url: str, api_key: str) -> None:
        self._client = httpx.Client(
            base_url=base_url, headers={"X-Api-Key": api_key}, timeout=httpx.Timeout(600, connect=30)
        )

    def close(self) -> None:
        self._client.close()

    def jobs(self, analyzer_version: str, limit: int) -> list[Job]:
        response = self._client.get(
            "/api/mix/worker/jobs", params={"analyzerVersion": analyzer_version, "limit": limit}
        )
        response.raise_for_status()
        return [
            Job(
                media_file_id=j["mediaFileId"], path=j["path"], size=j["size"],
                mtime_ms=j["mtimeMs"], format=j["format"], source_url=j["sourceUrl"],
            )
            for j in response.json()["jobs"]
        ]

    def download(self, source_url: str, dest: Path) -> None:
        with self._client.stream("GET", source_url) as response:
            response.raise_for_status()
            with dest.open("wb") as out:
                for chunk in response.iter_bytes(1 << 20):
                    out.write(chunk)

    def upload(
        self, media_file_id: int, analysis: dict, codec: str, vocals: Path, drums: Path
    ) -> bool:
        """Returns False when the server answers 409 (source changed)."""
        with vocals.open("rb") as v, drums.open("rb") as d:
            response = self._client.put(
                f"/api/mix/worker/assets/{media_file_id}",
                data={"analysis": json.dumps(analysis), "codec": codec},
                files={"vocals": (vocals.name, v), "drums": (drums.name, d)},
            )
        if response.status_code == 409:
            return False
        response.raise_for_status()
        return True

    def start_run(self) -> int:
        response = self._client.post("/api/mix/worker/runs")
        response.raise_for_status()
        return int(response.json()["runId"])

    def finish_run(self, run_id: int, outcome: str, uploaded: int, failed: int, source_changed: int) -> None:
        response = self._client.put(
            f"/api/mix/worker/runs/{run_id}",
            json={"outcome": outcome, "uploaded": uploaded, "failed": failed, "sourceChanged": source_changed},
        )
        response.raise_for_status()

    def fail(self, media_file_id: int, analyzer_version: str, error: str) -> None:
        response = self._client.post(
            f"/api/mix/worker/failures/{media_file_id}",
            json={"analyzerVersion": analyzer_version, "error": error[:2000]},
        )
        response.raise_for_status()
