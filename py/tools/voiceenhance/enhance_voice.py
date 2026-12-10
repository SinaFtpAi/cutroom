"""Command line wrapper kept from Studio: one wav in, one wav out.

Usage (from this folder, inside WSL):
    uv run python enhance_voice.py <in.wav> <out.wav>

The work lives in :mod:`voiceenhance.enhance`; this script only
parses the two paths and prints the measurements, exactly as the
Studio original did.
"""

import sys
from pathlib import Path

# Make the src/ layout importable when the script runs from a fresh
# checkout without an installed environment.
_SRC = Path(__file__).resolve().parent / "src"
if _SRC.is_dir() and str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))


def main(argv: list[str] | None = None) -> int:
    """Run the enhancement command line.

    Args:
        argv: Arguments without the program name. Defaults to
            ``sys.argv[1:]``.

    Returns:
        0 on success, 1 when the input is missing, 2 on bad usage.
    """
    from voiceenhance.enhance import enhance_file

    arguments = sys.argv[1:] if argv is None else argv
    if len(arguments) != 2:
        sys.stderr.write("usage: uv run python enhance_voice.py <in.wav> <out.wav>\n")
        return 2
    try:
        report = enhance_file(Path(arguments[0]), Path(arguments[1]))
    except FileNotFoundError as error:
        sys.stderr.write(f"{error}\n")
        return 1
    sys.stdout.write(f"wrote {Path(arguments[1]).resolve()}\n")
    sys.stdout.write(f"time: {report.seconds:.1f} s (model load and download included)\n")
    sys.stdout.write(f"peak VRAM allocated by torch: {report.peak_vram_gib:.2f} GiB\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
