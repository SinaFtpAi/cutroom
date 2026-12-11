"""Display rotation reading for the grade probe (task P4.05).

Split out of ``probe.py`` (review P4.05 finding 10) so the probe
file stays within the size guideline: this module owns only the
"which way up is the picture" question, because that answer changes
the dimensions every other probe consumer judges (skin crops and
the 4K thread rule) by.
"""

__all__ = ["_display_rotation", "display_rotation"]


def display_rotation(stream: dict[str, object], tags: dict[str, object]) -> int:
    """Read the display rotation normalised to 0..359 degrees.

    Side-data display matrix wins (the shape Blackmagic and phone
    MOV files probe as); the legacy stream ``rotate`` tag is the
    fallback, matching the TS media probe's order. A quarter turn
    matters because ffmpeg autorotates on decode: every consumer of
    the probed size (encode threads, matte skin region) must judge
    the display size, not the coded size.

    Tag keys match case-insensitively because containers disagree
    about case (Matroska stores ``ROTATE``, MP4 ``rotate``), and a
    float-string tag such as ``"90.0"`` parses to 90 rather than
    being dropped by an integer parse.

    Args:
        stream: First video stream dict from ffprobe JSON.
        tags: Merged stream and format tags, any key case.

    Returns:
        Normalised rotation in degrees, 0 when none is stored.
    """
    raw: object = None
    side_data = stream.get("side_data_list")
    if isinstance(side_data, list):
        for entry in side_data:
            if isinstance(entry, dict) and "rotation" in entry:
                raw = entry["rotation"]
    if raw is None:
        lowered_tags = {str(key).lower(): value for key, value in tags.items()}
        raw = lowered_tags.get("rotate")
    if isinstance(raw, bool):
        return 0
    if isinstance(raw, int):
        return raw % 360
    if isinstance(raw, float):
        return round(raw) % 360
    if isinstance(raw, str):
        try:
            return int(raw) % 360
        except ValueError:
            try:
                return round(float(raw)) % 360
            except ValueError:
                return 0
    return 0


def _display_rotation(stream: dict[str, object], tags: dict[str, object]) -> int:
    """Backwards-compatible private spelling of ``display_rotation``.

    Args:
        stream: First video stream dict from ffprobe JSON.
        tags: Merged stream and format tags, any key case.

    Returns:
        Normalised rotation in degrees, 0 when none is stored.
    """
    return display_rotation(stream, tags)
