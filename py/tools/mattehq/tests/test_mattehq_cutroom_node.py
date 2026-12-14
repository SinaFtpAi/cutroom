"""Tests for the mattehq bridge operation: BiRefNet alpha video."""

import hashlib
import io
import json
import shutil
import subprocess
import sys
import types
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from mattehq.cutroom_node import (
    CPU_FALLBACK_CODE,
    MISSING_INPUT_CODE,
    ML_MISSING_CODE,
    WEIGHTS_CODE,
    MatteRequest,
    gpu_lock,
    main,
    matte_handler,
)
from mattehq.mattehq import MatteRunReport, MatteWeightsError, ensure_model_weights

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]


def _request(tmp_path: Path, inputs: dict[str, str] | None = None) -> BridgeRequest:
    """Build one matte bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        inputs: Input name to path. Defaults to one ``video`` input.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="matte",
        params={"device": "cpu"},
        inputs={"video": str(tmp_path / "in.mp4")} if inputs is None else inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _fake_run_cpu(
    source: Path,
    output: Path,
    *,
    device: str,
    start_seconds: float,
    duration_seconds: float | None,
    models_dir: Path,
) -> MatteRunReport:
    """Fake the BiRefNet run: write a placeholder alpha and report CPU frames.

    Args:
        source: Input video path (unused by the fake).
        output: Alpha path to write, in the request tmp folder.
        device: Device the handler resolved (recorded in the report).
        start_seconds: Clip start offset (unused by the fake).
        duration_seconds: Clip duration limit (unused by the fake).
        models_dir: Model cache folder (unused by the fake).

    Returns:
        A report of 300 frames processed on the CPU.
    """
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(b"fake-alpha")
    return MatteRunReport(frames=300, seconds=1.0, device="cpu")


def test_matte_handler_writes_alpha_and_reports_cpu_estimate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run on the CPU: the alpha lands in out_dir with an info estimate finding.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the matte runner.
    """
    monkeypatch.setattr("mattehq.cutroom_node._run_matte", _fake_run_cpu)
    request = _request(tmp_path)

    # The CPU estimate below belongs to the full BiRefNet engine; the auto
    # engine default routes CPU runs to the lite ONNX engine (P8.07, covered
    # in test_mattehq_engines.py), so name the torch engine explicitly here.
    result = matte_handler(MatteRequest(engine="birefnet", device="cpu"), request)

    output_path = Path(result.outputs["alpha"])
    assert output_path == tmp_path / "out" / "alpha.mp4"
    assert output_path.read_bytes() == b"fake-alpha"
    assert not (tmp_path / "tmp" / "alpha.mp4").exists()
    assert len(result.findings) == 1
    finding = result.findings[0]
    assert finding.code == CPU_FALLBACK_CODE
    assert finding.severity.value == "info"
    assert finding.data is not None
    assert finding.data["device"] == "cpu"
    assert finding.data["frames"] == 300
    assert finding.data["estimatedSeconds"] == 300 * 2.5


def test_matte_handler_without_a_video_input_reports_the_missing_input(
    tmp_path: Path,
) -> None:
    """Refuse a request with no video input as one error finding, no outputs.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    result = matte_handler(MatteRequest(device="cpu"), _request(tmp_path, inputs={}))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [MISSING_INPUT_CODE]


def test_matte_handler_reports_missing_ml_stack(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Turn a missing optional ML stack into a kind error finding.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the matte runner.
    """

    def broken_run(
        source: Path,
        output: Path,
        *,
        device: str,
        start_seconds: float,
        duration_seconds: float | None,
        models_dir: Path,
    ) -> MatteRunReport:
        """Raise the import error a base install without the ml extra hits.

        Args:
            source: Input video path.
            output: Alpha path.
            device: Resolved device.
            start_seconds: Clip start offset.
            duration_seconds: Clip duration limit.
            models_dir: Model cache folder.

        Returns:
            Never returns.
        """
        msg = "No module named 'torch'"
        raise ImportError(msg)

    monkeypatch.setattr("mattehq.cutroom_node._run_matte", broken_run)

    result = matte_handler(
        MatteRequest(engine="birefnet", device="cpu"), _request(tmp_path)
    )

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [ML_MISSING_CODE]
    assert "extra" in result.findings[0].hint


def test_matte_handler_reports_failed_weights_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Turn a weights download or SHA-256 failure into a kind error finding.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the matte runner.
    """

    def broken_run(
        source: Path,
        output: Path,
        *,
        device: str,
        start_seconds: float,
        duration_seconds: float | None,
        models_dir: Path,
    ) -> MatteRunReport:
        """Raise the weights error a corrupt download produces.

        Args:
            source: Input video path.
            output: Alpha path.
            device: Resolved device.
            start_seconds: Clip start offset.
            duration_seconds: Clip duration limit.
            models_dir: Model cache folder.

        Returns:
            Never returns.
        """
        msg = "SHA-256 mismatch for model.safetensors"
        raise MatteWeightsError(msg)

    monkeypatch.setattr("mattehq.cutroom_node._run_matte", broken_run)

    result = matte_handler(
        MatteRequest(engine="birefnet", device="cpu"), _request(tmp_path)
    )

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [WEIGHTS_CODE]


def test_matte_handler_refuses_cuda_without_a_gpu_when_fallback_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stop a cuda request on a GPU-less machine when fallback is refused.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for faking GPU availability.
    """
    monkeypatch.setattr("mattehq.cutroom_node._gpu_available", lambda: False)

    result = matte_handler(
        MatteRequest(device="cuda", allow_cpu_fallback=False), _request(tmp_path)
    )

    assert result.outputs == {}
    assert result.findings[0].code == "CR-E2112"


def test_matte_handler_takes_the_gpu_lock_for_a_cuda_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hold the shared GPU lock while BiRefNet runs on the GPU.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for faking GPU availability and the lock.
    """
    held: list[str] = []

    @contextmanager
    def fake_lock() -> Iterator[None]:
        """Record lock entry and exit instead of touching the shared lock file."""
        held.append("enter")
        yield
        held.append("exit")

    observed: dict[str, bool] = {}

    def fake_run(
        source: Path,
        output: Path,
        *,
        device: str,
        start_seconds: float,
        duration_seconds: float | None,
        models_dir: Path,
    ) -> MatteRunReport:
        """Write the alpha and record whether the lock was held during the run.

        Args:
            source: Input video path.
            output: Alpha path to write.
            device: Resolved device.
            start_seconds: Clip start offset.
            duration_seconds: Clip duration limit.
            models_dir: Model cache folder.

        Returns:
            A report of 10 frames processed on the GPU.
        """
        observed["locked"] = held == ["enter"]
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"fake-alpha")
        return MatteRunReport(frames=10, seconds=1.0, device="cuda")

    monkeypatch.setattr("mattehq.cutroom_node._gpu_available", lambda: True)
    monkeypatch.setattr("mattehq.cutroom_node.gpu_lock", fake_lock)
    monkeypatch.setattr("mattehq.cutroom_node._run_matte", fake_run)

    result = matte_handler(MatteRequest(device="cuda"), _request(tmp_path))

    assert observed["locked"] is True
    assert held == ["enter", "exit"]
    assert result.findings == []
    assert result.outputs == {"alpha": str(tmp_path / "out" / "alpha.mp4")}


def test_gpu_lock_blocks_a_second_acquisition(tmp_path: Path) -> None:
    """A held GPU lock refuses a second non-blocking flock on another fd.

    Args:
        tmp_path: Pytest temp directory holding the fake lock file.
    """
    import fcntl

    lock_path = tmp_path / "gpu.lock"
    with gpu_lock(lock_path):
        other = lock_path.open("a+")
        try:
            with pytest.raises(OSError):
                fcntl.flock(other.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            other.close()


def test_run_matte_round_trips_one_request_to_one_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Dispatch one stdin request to one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the matte runner.
    """
    monkeypatch.setattr("mattehq.cutroom_node._run_matte", _fake_run_cpu)
    request = _request(tmp_path)
    # Name the torch engine: the bridge dispatch below must reach the fake
    # torch runner, not the P8.07 lite default for CPU runs.
    request = request.model_copy(
        update={
            "params": {
                "device": "cpu",
                "engine": "birefnet",
                "allowCpuFallback": True,
                "startSeconds": 0.0,
            }
        }
    )
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("matte", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"alpha": str(tmp_path / "out" / "alpha.mp4")}


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and one JSON error line.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    code = main([])

    captured = capsys.readouterr()
    assert code == 2
    assert captured.out == ""
    assert json.loads(captured.err)["level"] == "error"


def test_ensure_model_weights_accepts_a_cached_file_with_the_right_hash(tmp_path: Path) -> None:
    """Return the cached weights without downloading when the SHA-256 matches.

    Args:
        tmp_path: Pytest temp directory used as the fake model cache.
    """
    content = b"fake-weights"
    digest = hashlib.sha256(content).hexdigest()
    cache_dir = tmp_path / "models"
    snapshot = (
        cache_dir / "models--ZhengPeng7--BiRefNet-matting" / "snapshots" / "pinned-rev"
    )
    snapshot.mkdir(parents=True)
    (snapshot / "model.safetensors").write_bytes(content)

    def forbidden_download(*args: object, **kwargs: object) -> Path:
        """Fail the test if a perfectly good cache entry triggers a download.

        Args:
            *args: Snapshot download positional arguments.
            **kwargs: Snapshot download keyword arguments.

        Returns:
            Never returns.
        """
        msg = "download must not run for a valid cache entry"
        raise AssertionError(msg)

    path = ensure_model_weights(
        cache_dir, expected_sha256=digest, snapshot=forbidden_download
    )

    assert path == snapshot / "model.safetensors"


def test_ensure_model_weights_downloads_then_verifies_the_hash(tmp_path: Path) -> None:
    """Download into the cache on first use and verify the SHA-256 after.

    Args:
        tmp_path: Pytest temp directory used as the fake model cache.
    """
    content = b"downloaded-weights"
    digest = hashlib.sha256(content).hexdigest()
    cache_dir = tmp_path / "models"
    downloaded_to: dict[str, Path] = {}

    def fake_snapshot(*args: object, **kwargs: object) -> Path:
        """Write a fake snapshot layout and report its directory.

        Args:
            *args: Snapshot download positional arguments.
            **kwargs: Snapshot download keyword arguments, with cache_dir.

        Returns:
            The fake snapshot directory holding model.safetensors.
        """
        cache = Path(str(kwargs.get("cache_dir", cache_dir)))
        snapshot = cache / "models--ZhengPeng7--BiRefNet-matting" / "snapshots" / "rev"
        snapshot.mkdir(parents=True, exist_ok=True)
        (snapshot / "model.safetensors").write_bytes(content)
        downloaded_to["snapshot"] = snapshot
        return snapshot

    path = ensure_model_weights(cache_dir, expected_sha256=digest, snapshot=fake_snapshot)

    assert path == downloaded_to["snapshot"] / "model.safetensors"
    assert path.read_bytes() == content


def test_ensure_model_weights_rejects_a_corrupt_download(tmp_path: Path) -> None:
    """Raise when the downloaded file does not match the pinned SHA-256.

    Args:
        tmp_path: Pytest temp directory used as the fake model cache.
    """

    def fake_snapshot(*args: object, **kwargs: object) -> Path:
        """Write a corrupt snapshot layout and report its directory.

        Args:
            *args: Snapshot download positional arguments.
            **kwargs: Snapshot download keyword arguments, with cache_dir.

        Returns:
            The fake snapshot directory holding corrupt weights.
        """
        cache = Path(str(kwargs.get("cache_dir", cache_dir)))
        snapshot = cache / "models--ZhengPeng7--BiRefNet-matting" / "snapshots" / "rev"
        snapshot.mkdir(parents=True, exist_ok=True)
        (snapshot / "model.safetensors").write_bytes(b"corrupt")
        return snapshot

    cache_dir = tmp_path / "models"
    wrong_digest = hashlib.sha256(b"different").hexdigest()

    with pytest.raises(MatteWeightsError, match="SHA-256 mismatch"):
        ensure_model_weights(cache_dir, expected_sha256=wrong_digest, snapshot=fake_snapshot)


"""Extra mattehq unit tests appended to the bridge test file."""


def test_sha256_file_hashes_in_chunks(tmp_path: Path) -> None:
    """Hash one file and match the one-shot digest.

    Args:
        tmp_path: Pytest temp directory holding the hashed file.
    """
    from mattehq.mattehq import sha256_file

    payload = tmp_path / "weights.bin"
    payload.write_bytes(b"abc" * 1000)

    assert sha256_file(payload) == hashlib.sha256(b"abc" * 1000).hexdigest()


def test_probe_reads_a_synthetic_video(tmp_path: Path) -> None:
    """Probe size, frame rate, and count of an ffmpeg-made clip.

    Args:
        tmp_path: Pytest temp directory holding the synthetic clip.
    """
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        pytest.skip("ffmpeg is not on PATH")
    clip = tmp_path / "clip.mp4"
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=320x240:rate=25:duration=0.48",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(clip),
        ],
        check=True,
    )
    from mattehq.mattehq import probe

    info = probe(clip)

    assert (info.width, info.height) == (320, 240)
    assert float(info.fps) == pytest.approx(25.0)
    assert info.frame_count == 12


def test_resolve_cli_device_forces_cpu_and_refuses_cuda_without_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Resolve cpu directly and refuse cuda when no GPU answers.

    Args:
        monkeypatch: Pytest fixture for faking the torch import outcome.
    """
    from mattehq.mattehq import resolve_cli_device

    assert resolve_cli_device("cpu", allow_cpu_fallback=False) == "cpu"

    fake_torch = types.ModuleType("torch")
    fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False)  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "torch", fake_torch)

    with pytest.raises(RuntimeError, match="CUDA was requested"):
        resolve_cli_device("cuda", allow_cpu_fallback=False)
    assert resolve_cli_device("cuda", allow_cpu_fallback=True) == "cpu"
    assert resolve_cli_device("auto", allow_cpu_fallback=False) == "cpu"
