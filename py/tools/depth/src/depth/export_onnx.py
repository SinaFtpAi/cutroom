"""Export Depth Anything V2 Small (Apache-2.0) to ONNX for stills (task P8.10).

Run by ``setup.sh`` as ``python -m depth.export_onnx <dav2-clone>
<checkpoint.pth> <out.onnx>``. The upstream clone (pinned in
setup.sh) supplies the model class; this script only builds it,
loads the official Small checkpoint and traces it at the fixed
518x518 input the stills runner feeds. torch is imported lazily
inside :func:`export_onnx`, so importing this module stays light.
"""

from __future__ import annotations

import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

__all__ = ["export_onnx"]

# Upstream DepthAnythingV2 constructor keyword for the ViT-Small encoder.
_VITS_CONFIG: dict[str, Any] = {
    "encoder": "vits",
    "features": 64,
    "out_channels": [48, 96, 192, 384],
}


def export_onnx(dav2_dir: Path, checkpoint_path: Path, out_path: Path) -> Path:
    """Trace the DAV2 Small checkpoint to one fixed-shape ONNX file.

    Args:
        dav2_dir: Pinned Depth-Anything-V2 clone holding the model code.
        checkpoint_path: Official ``depth_anything_v2_vits.pth`` weights.
        out_path: ONNX file to write.

    Returns:
        The ONNX path it wrote.

    Raises:
        RuntimeError: When the clone has no model module to import.
    """
    sys.path.insert(0, str(dav2_dir))
    try:
        import onnxruntime
        import torch
        from depth_anything_v2.dpt import DepthAnythingV2
    except ImportError as error:
        msg = f"upstream Depth-Anything-V2 code is not importable from {dav2_dir}: {error}"
        raise RuntimeError(msg) from error

    model = DepthAnythingV2(**_VITS_CONFIG)
    state = torch.load(str(checkpoint_path), map_location="cpu", weights_only=True)
    model.load_state_dict(state)
    model.eval()

    out_path.parent.mkdir(parents=True, exist_ok=True)
    dummy = torch.zeros(1, 3, 518, 518)
    # Keep the prior model in place until the new file loads on the CPU.
    # Staging on the same filesystem makes the final rename atomic.
    with TemporaryDirectory(dir=out_path.parent, prefix=".dav2-export-") as staging:
        part_path = Path(staging) / f"{out_path.name}.part"
        torch.onnx.export(
            model,
            dummy,
            str(part_path),
            input_names=["image"],
            output_names=["depth"],
            opset_version=17,
            do_constant_folding=True,
            # The dynamo exporter needs onnxscript, which the ml extra lacks.
            dynamo=False,
        )
        onnxruntime.InferenceSession(str(part_path), providers=["CPUExecutionProvider"])
        part_path.replace(out_path)
    return out_path


def main(argv: list[str] | None = None) -> int:
    """CLI entry point: ``export_onnx <dav2-clone> <checkpoint.pth> <out.onnx>``.

    Args:
        argv: Arguments without the program name. Defaults to sys.argv.

    Returns:
        0 on success, 2 when the argument count is wrong.
    """
    arguments = sys.argv[1:] if argv is None else argv
    if len(arguments) != 3:
        print("usage: python -m depth.export_onnx <dav2-clone> <checkpoint.pth> <out.onnx>")
        return 2
    dav2_dir, checkpoint, out = (Path(value) for value in arguments)
    export_onnx(dav2_dir, checkpoint, out)
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
