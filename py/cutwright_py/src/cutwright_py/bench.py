"""Read host-local CPU timings from the core BenchEngineEntry contract."""

import json
import math
import os
import platform
import socket
from pathlib import Path


def find_bench_dir() -> Path | None:
    """Find the configured bench folder or walk up from the working directory."""
    override = os.environ.get("CUTWRIGHT_BENCH_DIR", "")
    if override:
        candidate = Path(override)
        return candidate if candidate.is_dir() else None
    current = Path.cwd()
    for _ in range(5):
        bench = current / "bench"
        if bench.is_dir():
            return bench
        if current.parent == current:
            break
        current = current.parent
    return None


def bench_host_key() -> str:
    """Mirror core's hostname and first CPU model key on the benchmark host."""
    try:
        cpuinfo = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
    except OSError:
        cpuinfo = ""
    cpu_model = next(
        (
            line.partition(":")[2].strip()
            for line in cpuinfo.splitlines()
            if line.partition(":")[0].strip() == "model name"
        ),
        "",
    )
    parts = [socket.gethostname().strip(), cpu_model or platform.processor().strip()]
    return "--".join(filter(None, parts)) or "unknown-host"


def _positive_number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) and number > 0 else None


def _host_entries(report: object, host: str) -> list[object]:
    if isinstance(report, list):
        return report
    if not isinstance(report, dict):
        return []
    report_host = report.get("host")
    if isinstance(report_host, str) and report_host and report_host != host:
        return []
    # Core uses nullish precedence for the canonical key and legacy aliases.
    for key in ("entries", "results", "engines"):
        entries = report.get(key)
        if entries is not None:
            return entries if isinstance(entries, list) else []
    return []


def read_cpu_beat_cost(
    bench_dir: Path, *, host: str, node: str, engine: str, frames: int
) -> float | None:
    """Return estimated seconds from the first usable CPU measurement for a beat.

    Reports measured on a different host are ignored. Hostless reports read as in
    core's bench loader. Missing or unusable data leaves the caller's planning rate
    in effect.
    """
    for report_path in sorted(bench_dir.glob("*.json")):
        try:
            report: object = json.loads(report_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        for entry in _host_entries(report, host):
            if not isinstance(entry, dict):
                continue
            if (entry.get("node"), entry.get("engine"), entry.get("device")) != (
                node,
                engine,
                "cpu",
            ):
                continue
            quality = entry.get("qualityPass")
            if quality is None:
                quality = entry.get("passed")
            if quality is not None and quality is not True:
                continue
            input_frames = _positive_number(entry.get("inputFrames"))
            wall_time = _positive_number(entry.get("wallTimeSeconds"))
            if input_frames is not None and wall_time is not None:
                estimate = frames * (wall_time / input_frames)
                if math.isfinite(estimate):
                    return estimate
    return None
